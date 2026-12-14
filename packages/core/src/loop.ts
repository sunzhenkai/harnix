import { HarnixError, toHarnixError } from './errors.js';
import {
  allowAllPermissions,
  combineSignals,
  createRunId,
  HarnessEventEmitter,
  throwIfAborted,
} from './helpers.js';
import type {
  HarnessMessage,
  HarnessReasoningEffort,
  HarnessRunOptions,
  HarnessRunRequest,
  HarnessRunResult,
  HarnessStopReason,
  HarnessTool,
  HarnessToolCall,
  HarnessToolChoice,
  HarnessUsage,
} from './types.js';

export interface ToolLoopTurnContext {
  readonly turn: number;
  readonly signal: AbortSignal;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly toolChoice?: HarnessToolChoice;
  readonly reasoningEffort?: HarnessReasoningEffort;
  readonly thinkingBudgetTokens?: number;
  readonly onTextDelta: (text: string) => Promise<void>;
  readonly onThoughtDelta: (text: string) => Promise<void>;
}

export interface ToolLoopTurnOutput {
  readonly text: string;
  readonly thinking: string;
  readonly thinkingSignature?: string;
  readonly toolCalls: readonly HarnessToolCall[];
  readonly usage: HarnessUsage;
  readonly truncated: boolean;
}

export interface ToolLoopConfig {
  readonly harnessId: string;
  readonly runIdPrefix?: string;
  readonly defaultTools?: readonly HarnessTool[];
  readonly defaultMaxTurns?: number;
  readonly defaultMaxToolCalls?: number;
  readonly defaultMaxToolCallsPerTurn?: number;
  readonly request: HarnessRunRequest;
  readonly options?: HarnessRunOptions;
  readonly invokeTurn: (ctx: ToolLoopTurnContext) => Promise<ToolLoopTurnOutput>;
  readonly onAssistantMessage?: (message: HarnessMessage) => void;
  readonly onToolMessage?: (message: HarnessMessage) => void;
}

const DEFAULT_MAX_TURNS = 16;
const DEFAULT_MAX_TOOL_CALLS = 64;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new HarnixError('CANCELLED', 'Execution cancelled'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      promise.catch(() => {});
      reject(new HarnixError('CANCELLED', 'Execution cancelled'));
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Shared multi-turn tool-use execution loop with permission checks, budget enforcement,
 * cancellation, and standardized HarnessEvent emission.
 */
export async function runToolLoop(config: ToolLoopConfig): Promise<HarnessRunResult> {
  const { request } = config;
  const runOptions = config.options ?? {};

  if (!request.input.trim() && !(request.attachments && request.attachments.length > 0)) {
    throw new HarnixError('INVALID_REQUEST', 'HarnessRunRequest.input must not be empty');
  }

  const runId = request.runId ?? createRunId(config.runIdPrefix ?? config.harnessId);
  const emitter = new HarnessEventEmitter(runId, request.sessionId, runOptions.onEvent);
  const { signal, cleanup } = combineSignals(runOptions.signal, request.limits?.timeoutMs);

  const tools = request.tools ?? config.defaultTools ?? [];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const maxTurns = request.limits?.maxTurns ?? config.defaultMaxTurns ?? DEFAULT_MAX_TURNS;
  const maxToolCalls = request.limits?.maxToolCalls ?? config.defaultMaxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxToolCallsPerTurn = request.limits?.maxToolCallsPerTurn ?? config.defaultMaxToolCallsPerTurn;
  const onPermission = runOptions.onPermission ?? allowAllPermissions;
  const onDebug = runOptions.onDebug;

  const generatedMessages: HarnessMessage[] = [
    {
      role: 'user',
      content: request.input,
      ...(request.attachments && request.attachments.length > 0 ? { attachments: request.attachments } : {}),
    },
  ];

  let turns = 0;
  let totalToolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let finalText = '';
  let finalThinking = '';
  let stopReason: HarnessStopReason = 'completed';

  try {
    await emitter.emit({ type: 'run.started', harnessId: config.harnessId });

    while (true) {
      throwIfAborted(signal);
      if (turns >= maxTurns) {
        stopReason = 'max_turns';
        break;
      }
      turns += 1;
      const stepName = `round_${turns - 1}`;
      onDebug?.({
        step: stepName,
        phase: 'llm_request',
        message: `${stepName} LLM request`,
        payload: {
          turn: turns,
          tools_count: tools.length,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          ...(request.toolChoice !== undefined ? { tool_choice: request.toolChoice } : {}),
        },
      });

      const turnResult = await raceWithAbort(
        config.invokeTurn({
          turn: turns,
          signal,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          toolChoice: request.toolChoice,
          reasoningEffort: request.reasoningEffort,
          thinkingBudgetTokens: request.thinkingBudgetTokens,
          onTextDelta: async (delta) => {
            if (signal.aborted) return;
            await emitter.emit({ type: 'text.delta', text: delta });
          },
          onThoughtDelta: async (delta) => {
            if (signal.aborted) return;
            await emitter.emit({ type: 'thought.delta', text: delta });
          },
        }),
        signal,
      );
      throwIfAborted(signal);

      onDebug?.({
        step: stepName,
        phase: 'llm_response',
        message: `${stepName} LLM response`,
        payload: {
          turn: turns,
          text_chars: turnResult.text.length,
          tool_calls_count: turnResult.toolCalls.length,
          truncated: turnResult.truncated,
        },
      });

      inputTokens += turnResult.usage.inputTokens ?? 0;
      outputTokens += turnResult.usage.outputTokens ?? 0;
      totalTokens +=
        turnResult.usage.totalTokens ??
        (turnResult.usage.inputTokens ?? 0) + (turnResult.usage.outputTokens ?? 0);

      await emitter.emit({
        type: 'usage.updated',
        usage: { turns, toolCalls: totalToolCalls, inputTokens, outputTokens, totalTokens },
      });

      finalText = turnResult.text;
      if (turnResult.thinking) finalThinking += turnResult.thinking;

      const effectiveToolCalls =
        maxToolCallsPerTurn !== undefined &&
        maxToolCallsPerTurn > 0 &&
        turnResult.toolCalls.length > maxToolCallsPerTurn
          ? turnResult.toolCalls.slice(0, maxToolCallsPerTurn)
          : turnResult.toolCalls;

      if (effectiveToolCalls.length < turnResult.toolCalls.length) {
        onDebug?.({
          step: stepName,
          phase: 'tool_calls_truncated',
          message: `Truncated tool calls from ${turnResult.toolCalls.length} to ${effectiveToolCalls.length}`,
          payload: { max_tool_calls_per_turn: maxToolCallsPerTurn },
        });
      }

      const assistantMsg: HarnessMessage = {
        role: 'assistant',
        content: turnResult.text,
        ...(turnResult.thinking ? { thinking: turnResult.thinking } : {}),
        ...(turnResult.thinkingSignature ? { thinkingSignature: turnResult.thinkingSignature } : {}),
        ...(effectiveToolCalls.length > 0 ? { toolCalls: effectiveToolCalls } : {}),
      };
      generatedMessages.push(assistantMsg);
      config.onAssistantMessage?.(assistantMsg);

      if (request.limits?.maxTokens !== undefined && totalTokens >= request.limits.maxTokens) {
        stopReason = 'max_tokens';
        break;
      }

      if (effectiveToolCalls.length === 0) {
        stopReason = turnResult.truncated ? 'max_tokens' : 'completed';
        break;
      }

      const executeCall = async (
        call: HarnessToolCall,
      ): Promise<{ content: string; isError: boolean; durationMs: number }> => {
        const tool = toolMap.get(call.name);
        const toolStartedAt = Date.now();
        let content: string;
        let isError = false;
        if (!tool) {
          content = `Unknown tool: ${call.name}`;
          isError = true;
        } else {
          try {
            const executed = await raceWithAbort(
              Promise.resolve(
                tool.execute(call.arguments, {
                  runId,
                  sessionId: request.sessionId,
                  signal,
                  emitUpdate: async (message, data) => {
                    if (signal.aborted) return;
                    await emitter.emit({
                      type: 'tool.updated',
                      toolCallId: call.id,
                      toolName: call.name,
                      title: message,
                      ...(data !== undefined ? { output: data } : {}),
                    });
                  },
                }),
              ),
              signal,
            );
            throwIfAborted(signal);
            content = executed.content;
            isError = executed.isError ?? false;
          } catch (toolErr) {
            throwIfAborted(signal);
            content = toolErr instanceof Error ? toolErr.message : String(toolErr);
            isError = true;
          }
        }
        return { content, isError, durationMs: Date.now() - toolStartedAt };
      };

      const authorizeCall = async (call: HarnessToolCall): Promise<string | undefined> => {
        throwIfAborted(signal);
        if (totalToolCalls >= maxToolCalls) {
          throw new HarnixError('BUDGET_EXHAUSTED', `Exceeded maxToolCalls limit (${maxToolCalls})`);
        }
        totalToolCalls += 1;

        const permRequest = {
          requestId: `${runId}_perm_${totalToolCalls}`,
          toolName: call.name,
          title: `Execute tool ${call.name}`,
          input: call.arguments,
        };
        await emitter.emit({ type: 'permission.requested', request: permRequest });
        const decision = await raceWithAbort(Promise.resolve(onPermission(permRequest, signal)), signal);
        throwIfAborted(signal);
        await emitter.emit({
          type: 'permission.resolved',
          requestId: permRequest.requestId,
          decision,
        });
        if (decision.outcome === 'cancel') {
          throw new HarnixError('CANCELLED', decision.reason || 'Tool execution cancelled');
        }
        if (decision.outcome !== 'allow') {
          return decision.reason || `Tool '${call.name}' execution ${decision.outcome}`;
        }
        return undefined;
      };

      const recordDenied = async (call: HarnessToolCall, denialContent: string): Promise<void> => {
        const toolMsg: HarnessMessage = {
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: denialContent,
          isError: true,
        };
        generatedMessages.push(toolMsg);
        config.onToolMessage?.(toolMsg);
        onDebug?.({
          step: stepName,
          phase: 'tool_result',
          message: `${call.name} denied`,
          payload: { tool_name: call.name, denied: true, reason: denialContent },
        });
        await emitter.emit({
          type: 'tool.completed',
          toolCallId: call.id,
          toolName: call.name,
          content: denialContent,
          isError: true,
        });
      };

      const recordExecuted = async (
        call: HarnessToolCall,
        outcome: { content: string; isError: boolean; durationMs: number },
      ): Promise<void> => {
        onDebug?.({
          step: stepName,
          phase: 'tool_result',
          message: `${call.name} executed`,
          payload: {
            tool_name: call.name,
            duration_ms: outcome.durationMs,
            is_error: outcome.isError,
            result_chars: outcome.content.length,
          },
        });
        const toolMsg: HarnessMessage = {
          role: 'tool',
          toolCallId: call.id,
          toolName: call.name,
          content: outcome.content,
          isError: outcome.isError,
        };
        generatedMessages.push(toolMsg);
        config.onToolMessage?.(toolMsg);
        await emitter.emit({
          type: 'tool.completed',
          toolCallId: call.id,
          toolName: call.name,
          content: outcome.content,
          isError: outcome.isError,
        });
      };

      if (request.parallelToolCalls && effectiveToolCalls.length > 1) {
        const authorizations: Array<{ call: HarnessToolCall; denialContent?: string }> = [];
        for (const call of effectiveToolCalls) {
          const denialContent = await authorizeCall(call);
          authorizations.push({ call, denialContent });
        }

        for (const entry of authorizations) {
          if (entry.denialContent === undefined) {
            await emitter.emit({
              type: 'tool.started',
              toolCallId: entry.call.id,
              toolName: entry.call.name,
              input: entry.call.arguments,
            });
          }
        }

        const outcomes = await Promise.all(
          authorizations.map(async (entry) => {
            if (entry.denialContent !== undefined) {
              return { kind: 'denied' as const, call: entry.call, denialContent: entry.denialContent };
            }
            const executed = await executeCall(entry.call);
            return { kind: 'executed' as const, call: entry.call, executed };
          }),
        );

        for (const outcome of outcomes) {
          if (outcome.kind === 'denied') {
            await recordDenied(outcome.call, outcome.denialContent);
          } else {
            await recordExecuted(outcome.call, outcome.executed);
          }
        }
      } else {
        for (const call of effectiveToolCalls) {
          const denialContent = await authorizeCall(call);
          if (denialContent !== undefined) {
            await recordDenied(call, denialContent);
            continue;
          }

          await emitter.emit({
            type: 'tool.started',
            toolCallId: call.id,
            toolName: call.name,
            input: call.arguments,
          });

          const executed = await executeCall(call);
          await recordExecuted(call, executed);
        }
      }
    }

    const result: HarnessRunResult = {
      runId,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      text: finalText,
      ...(finalThinking ? { thinking: finalThinking } : {}),
      stopReason,
      messages: generatedMessages,
      usage: { turns, toolCalls: totalToolCalls, inputTokens, outputTokens, totalTokens },
    };
    await emitter.emit({ type: 'run.completed', result });
    return result;
  } catch (error) {
    const harnixError = toHarnixError(error, 'PROVIDER_ERROR');
    await emitter.emit({ type: 'run.failed', error: harnixError });
    throw harnixError;
  } finally {
    cleanup();
  }
}
