import {
  createAssistantMessageEventStream,
  stream as piStream,
  type AssistantMessage,
  type Context,
  type Message as PiMessage,
  type Model,
  type Tool as PiTool,
  type ToolCall as PiToolCall,
} from '@mariozechner/pi-ai';
import {
  runAgentLoop,
  type AgentContext,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from '@mariozechner/pi-agent-core';
import {
  allowAllPermissions,
  combineSignals,
  createRunId,
  HarnessEventEmitter,
  HarnixError,
  InMemoryHarnessSession,
  isClaudeAdaptiveThinkingModel,
  isMiniMaxBaseUrl,
  streamFromRun,
  toHarnixError,
  type Harness,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessReasoningEffort,
  type HarnessRunOptions,
  type HarnessRunRequest,
  type HarnessRunResult,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessStopReason,
  type HarnessTool,
  type HarnessToolCall,
  type HarnessToolChoice,
  type HarnessUsage,
  type PermissionRequest,
} from '@harnix/core';

const DEFAULT_MAX_TURNS = 16;
const DEFAULT_MAX_TOOL_CALLS = 64;

export type PiAdapterKind = 'openai-compatible' | 'anthropic';

export interface PiModelRoute {
  readonly adapterKind: PiAdapterKind;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
  readonly headers?: Record<string, string>;
  readonly reasoning?: boolean;
  readonly reasoningEffort?: HarnessReasoningEffort;
  readonly thinkingBudgetTokens?: number;
  readonly maxTokens?: number;
  readonly contextWindow?: number;
}

export interface PiTurnInput {
  readonly route: PiModelRoute;
  readonly context: Context;
  readonly signal: AbortSignal;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly toolChoice?: HarnessToolChoice;
  readonly reasoningEffort?: HarnessReasoningEffort;
  readonly thinkingBudgetTokens?: number;
  readonly onTextDelta: (text: string) => Promise<void> | void;
  readonly onThoughtDelta: (text: string) => Promise<void> | void;
}

export interface PiTurnOutput {
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: readonly HarnessToolCall[];
  readonly usage: HarnessUsage;
  readonly truncated: boolean;
  readonly assistantMessage?: AssistantMessage;
}

export type PiTurnInvoker = (input: PiTurnInput) => Promise<PiTurnOutput>;

export interface PiHarnessOptions {
  readonly route: PiModelRoute;
  readonly defaultTools?: readonly HarnessTool[];
  readonly maxTurns?: number;
  readonly maxToolCalls?: number;
  readonly maxToolCallsPerTurn?: number;
  readonly invoker?: PiTurnInvoker;
}

function normalizePiBaseUrl(route: PiModelRoute): string {
  const trimmed = route.baseUrl.replace(/\/+$/u, '');
  return route.adapterKind === 'anthropic' ? trimmed.replace(/\/v1$/u, '') : trimmed;
}

export function buildPiModel(
  route: PiModelRoute,
  options?: { readonly hasImages?: boolean },
): Model<'openai-completions' | 'anthropic-messages'> {
  return {
    id: route.modelId,
    name: route.modelId,
    api: route.adapterKind === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    provider: route.adapterKind,
    baseUrl: normalizePiBaseUrl(route),
    reasoning: route.reasoning ?? false,
    input: options?.hasImages ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: route.contextWindow ?? 128_000,
    maxTokens: route.maxTokens ?? 4_096,
    ...(route.headers ? { headers: route.headers } : {}),
  };
}

export function toPiMessages(messages: readonly HarnessMessage[]): PiMessage[] {
  const out: PiMessage[] = [];
  const now = Date.now();
  for (const msg of messages) {
    if (msg.role === 'user') {
      if (msg.attachments && msg.attachments.length > 0) {
        const blocks: Array<
          { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        > = [];
        if (msg.content.trim()) {
          blocks.push({ type: 'text', text: msg.content });
        }
        for (const att of msg.attachments) {
          blocks.push({
            type: 'image' as const,
            data: att.dataBase64,
            mimeType: att.mimeType,
          });
        }
        out.push({
          role: 'user',
          content: blocks,
          timestamp: now,
        });
      } else {
        out.push({ role: 'user', content: msg.content, timestamp: now });
      }
    } else if (msg.role === 'system') {
      out.push({ role: 'user', content: `[System]\n${msg.content}`, timestamp: now });
    } else if (msg.role === 'assistant') {
      const content: AssistantMessage['content'] = [];
      if (msg.thinking) {
        content.push({
          type: 'thinking',
          thinking: msg.thinking,
          ...(msg.thinkingSignature ? { thinkingSignature: msg.thinkingSignature } : {}),
        });
      }
      if (msg.content) {
        content.push({ type: 'text', text: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        content.push({
          type: 'toolCall',
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
      out.push({
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: 'harnix',
        model: 'history',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? 'toolUse' : 'stop',
        timestamp: now,
      });
    } else if (msg.role === 'tool') {
      out.push({
        role: 'toolResult',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: [{ type: 'text', text: msg.content }],
        isError: msg.isError ?? false,
        timestamp: now,
      });
    }
  }
  return out;
}

export function toPiTools(tools: readonly HarnessTool[]): PiTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as PiTool['parameters'],
  }));
}

function buildOnPayload(
  route: PiModelRoute,
  reasoningEffort?: HarnessReasoningEffort,
  thinkingBudgetTokens?: number,
): ((payload: unknown) => unknown) | undefined {
  const effectiveEffort = reasoningEffort ?? route.reasoningEffort;
  const effectiveBudget = thinkingBudgetTokens ?? route.thinkingBudgetTokens;

  if (effectiveEffort === undefined && (effectiveBudget === undefined || effectiveBudget <= 0)) {
    return undefined;
  }

  return (payload: unknown): unknown => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const next = { ...(payload as Record<string, unknown>) };
    if (route.adapterKind === 'anthropic') {
      if (effectiveBudget !== undefined && effectiveBudget > 0) {
        next['thinking'] = { type: 'enabled', budget_tokens: effectiveBudget };
        delete next['temperature'];
      } else if (effectiveEffort !== undefined) {
        if (isMiniMaxBaseUrl(route.baseUrl)) {
          next['output_config'] = { effort: effectiveEffort };
          const thinking = next['thinking'] as { type?: string } | undefined;
          if (thinking?.type === 'disabled') delete next['thinking'];
        } else if (isClaudeAdaptiveThinkingModel(route.modelId)) {
          next['thinking'] = next['thinking'] ?? { type: 'adaptive' };
          next['output_config'] = { effort: effectiveEffort };
          delete next['temperature'];
        }
      }
    } else if (route.adapterKind === 'openai-compatible' && effectiveEffort !== undefined) {
      if (next['reasoning_effort'] === undefined) {
        next['reasoning_effort'] = effectiveEffort;
      }
    }
    return next;
  };
}

function contextHasImages(context: Context): boolean {
  return context.messages.some(
    (msg) =>
      msg.role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.some((part) => part.type === 'image'),
  );
}

function mapToolChoice(
  route: PiModelRoute,
  toolChoice: HarnessToolChoice | undefined,
  toolsCount: number,
): 'auto' | 'none' | 'required' | 'any' | undefined {
  if (!toolChoice || toolsCount === 0) return undefined;
  if (route.adapterKind === 'anthropic' && toolChoice === 'required') return 'any';
  return toolChoice;
}

function extractTextFromAssistant(message: AssistantMessage): string {
  return message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function extractThinkingFromAssistant(message: AssistantMessage): string {
  return message.content
    .filter((part): part is { type: 'thinking'; thinking: string } => part.type === 'thinking')
    .map((part) => part.thinking)
    .join('');
}

function extractThinkingSignature(message: AssistantMessage): string | undefined {
  for (const part of message.content) {
    if (part.type === 'thinking' && part.thinkingSignature) {
      return part.thinkingSignature;
    }
  }
  return undefined;
}

function extractToolCallsFromAssistant(message: AssistantMessage): HarnessToolCall[] {
  return message.content
    .filter((part): part is PiToolCall => part.type === 'toolCall')
    .map((part) => ({
      id: part.id,
      name: part.name,
      arguments: part.arguments,
    }));
}

function extractTextFromToolContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content
    .filter((part): part is { type: 'text'; text: string } => Boolean(part && typeof part === 'object' && (part as { type?: string }).type === 'text'))
    .map((part) => part.text)
    .join('\n');
}

function toHarnessMessages(messages: readonly AgentMessage[]): HarnessMessage[] {
  const out: HarnessMessage[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !('role' in msg)) continue;
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        out.push({ role: 'user', content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('');
        const attachments = msg.content
          .filter((p): p is { type: 'image'; data: string; mimeType: string } => p.type === 'image')
          .map((p) => ({ kind: 'image' as const, mimeType: p.mimeType, dataBase64: p.data }));
        out.push({
          role: 'user',
          content: text,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
    } else if (msg.role === 'assistant') {
      const assistant = msg as AssistantMessage;
      const thinking = extractThinkingFromAssistant(assistant);
      const thinkingSignature = extractThinkingSignature(assistant);
      const toolCalls = extractToolCallsFromAssistant(assistant);
      out.push({
        role: 'assistant',
        content: extractTextFromAssistant(assistant),
        ...(thinking ? { thinking } : {}),
        ...(thinkingSignature ? { thinkingSignature } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
    } else if (msg.role === 'toolResult') {
      out.push({
        role: 'tool',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: extractTextFromToolContent(msg.content),
        isError: msg.isError,
      });
    }
  }
  return out;
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  createAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      promise.catch(() => {});
      reject(createAbortError());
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

export const defaultPiTurnInvoker: PiTurnInvoker = async ({
  route,
  context,
  signal,
  temperature,
  maxTokens,
  toolChoice,
  reasoningEffort,
  thinkingBudgetTokens,
  onTextDelta,
  onThoughtDelta,
}) => {
  const model = buildPiModel(route, { hasImages: contextHasImages(context) });
  const mappedToolChoice = mapToolChoice(route, toolChoice, context.tools?.length ?? 0);
  const onPayload = buildOnPayload(route, reasoningEffort, thinkingBudgetTokens);

  const eventStream = piStream(model, context, {
    apiKey: route.apiKey,
    maxTokens: maxTokens ?? route.maxTokens ?? 4_096,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(route.headers ? { headers: route.headers } : {}),
    ...(mappedToolChoice !== undefined ? { toolChoice: mappedToolChoice } : {}),
    ...(onPayload ? { onPayload } : {}),
    signal,
  });

  let streamedText = '';
  let streamedThinking = '';
  let finalMessage: AssistantMessage | undefined;

  for await (const event of eventStream) {
    if (event.type === 'text_delta') {
      streamedText += event.delta;
      await onTextDelta(event.delta);
    } else if (event.type === 'thinking_delta') {
      streamedThinking += event.delta;
      await onThoughtDelta(event.delta);
    } else if (event.type === 'done') {
      finalMessage = event.message;
    } else if (event.type === 'error') {
      if (event.reason === 'aborted') {
        throw new HarnixError('CANCELLED', 'Pi execution aborted');
      }
      throw new HarnixError('PROVIDER_ERROR', event.error.errorMessage ?? 'Pi provider call failed');
    }
  }

  const message = finalMessage ?? (await eventStream.result());
  if (message.stopReason === 'error') {
    throw new HarnixError('PROVIDER_ERROR', message.errorMessage ?? 'Pi provider call failed');
  }
  if (message.stopReason === 'aborted') {
    throw new HarnixError('CANCELLED', 'Pi execution aborted');
  }

  return {
    text: streamedText || extractTextFromAssistant(message),
    thinking: streamedThinking || extractThinkingFromAssistant(message),
    toolCalls: extractToolCallsFromAssistant(message),
    usage: {
      inputTokens: message.usage.input,
      outputTokens: message.usage.output,
      totalTokens: message.usage.totalTokens,
    },
    truncated: message.stopReason === 'length',
    assistantMessage: message,
  };
};

function createInvokerStreamFn(
  invoker: PiTurnInvoker,
  route: PiModelRoute,
  request: HarnessRunRequest,
): StreamFn {
  return (model, context, options) => {
    const eventStream = createAssistantMessageEventStream();
    const signal = options?.signal ?? new AbortController().signal;

    void (async () => {
      const partial: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      eventStream.push({ type: 'start', partial });

      try {
        const output = await invoker({
          route,
          context,
          signal,
          temperature: request.temperature,
          maxTokens: request.maxTokens,
          toolChoice: request.toolChoice,
          reasoningEffort: request.reasoningEffort ?? route.reasoningEffort,
          thinkingBudgetTokens: request.thinkingBudgetTokens ?? route.thinkingBudgetTokens,
          onTextDelta: (delta) => {
            eventStream.push({ type: 'text_delta', contentIndex: 0, delta, partial });
          },
          onThoughtDelta: (delta) => {
            eventStream.push({ type: 'thinking_delta', contentIndex: 0, delta, partial });
          },
        });

        const finalMessage: AssistantMessage =
          output.assistantMessage ?? {
            role: 'assistant',
            content: [
              ...(output.thinking ? [{ type: 'thinking' as const, thinking: output.thinking }] : []),
              ...(output.text ? [{ type: 'text' as const, text: output.text }] : []),
              ...output.toolCalls.map((tc) => ({
                type: 'toolCall' as const,
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
              })),
            ],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: output.usage.inputTokens ?? 0,
              output: output.usage.outputTokens ?? 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens:
                output.usage.totalTokens ??
                (output.usage.inputTokens ?? 0) + (output.usage.outputTokens ?? 0),
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: output.toolCalls.length > 0 ? 'toolUse' : output.truncated ? 'length' : 'stop',
            timestamp: Date.now(),
          };

        const doneReason =
          finalMessage.stopReason === 'toolUse'
            ? 'toolUse'
            : finalMessage.stopReason === 'length'
              ? 'length'
              : 'stop';
        eventStream.push({ type: 'done', reason: doneReason, message: finalMessage });
        eventStream.end(finalMessage);
      } catch (error) {
        const isAborted =
          signal.aborted || (error instanceof HarnixError && error.code === 'CANCELLED');
        const errMessage: AssistantMessage = {
          ...partial,
          stopReason: isAborted ? 'aborted' : 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
        };
        eventStream.push({
          type: 'error',
          reason: isAborted ? 'aborted' : 'error',
          error: errMessage,
        });
        eventStream.end(errMessage);
      }
    })();

    return eventStream;
  };
}

/**
 * Harness implementation powered by `@mariozechner/pi-agent-core` (`runAgentLoop`)
 * and `@mariozechner/pi-ai` under the unified @harnix/core contract.
 */
export class PiHarness implements Harness {
  readonly capabilities: HarnessCapabilities = {
    id: 'pi',
    name: 'Harnix Pi Harness',
    version: '0.2.0',
    supported: ['streaming', 'thinking', 'tools', 'sessions', 'cancellation', 'permissions'],
  };

  private readonly customInvoker?: PiTurnInvoker;

  constructor(private readonly options: PiHarnessOptions) {
    this.customInvoker = options.invoker;
  }

  async run(request: HarnessRunRequest, runOptions: HarnessRunOptions = {}): Promise<HarnessRunResult> {
    if (!request.input.trim() && !(request.attachments && request.attachments.length > 0)) {
      throw new HarnixError('INVALID_REQUEST', 'HarnessRunRequest.input must not be empty');
    }

    const runId = request.runId ?? createRunId('pi');
    const emitter = new HarnessEventEmitter(runId, request.sessionId, runOptions.onEvent);
    const { signal: externalSignal, cleanup } = combineSignals(runOptions.signal, request.limits?.timeoutMs);
    const loopAbort = new AbortController();
    let terminalError: HarnixError | undefined;
    const markAborted = (): HarnixError => {
      terminalError = terminalError ?? new HarnixError('CANCELLED', 'Pi execution aborted');
      return terminalError;
    };
    const onExternalAbort = (): void => {
      markAborted();
      loopAbort.abort(externalSignal.reason);
    };
    if (externalSignal.aborted) {
      markAborted();
      loopAbort.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const loopSignal = loopAbort.signal;

    const tools = request.tools ?? this.options.defaultTools ?? [];
    const maxTurns = request.limits?.maxTurns ?? this.options.maxTurns ?? DEFAULT_MAX_TURNS;
    const maxToolCalls = request.limits?.maxToolCalls ?? this.options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    const maxToolCallsPerTurn =
      request.limits?.maxToolCallsPerTurn ?? this.options.maxToolCallsPerTurn;
    const onPermission = runOptions.onPermission ?? allowAllPermissions;

    const agentTools: AgentTool[] = tools.map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters as AgentTool['parameters'],
      execute: async (_toolCallId, params, toolSignal, onUpdate) => {
        const effectiveSignal = toolSignal ?? loopSignal;
        const executed = await raceWithAbort(
          Promise.resolve(
            tool.execute((params ?? {}) as Record<string, unknown>, {
              runId,
              sessionId: request.sessionId,
              signal: effectiveSignal,
              emitUpdate: async (message, data) => {
                if (effectiveSignal.aborted) return;
                onUpdate?.({
                  content: [{ type: 'text', text: message }],
                  details: { title: message, output: data },
                });
              },
            }),
          ),
          effectiveSignal,
          markAborted,
        );
        if (effectiveSignal.aborted) {
          throw markAborted();
        }
        if (executed.isError) {
          throw new Error(executed.content);
        }
        return {
          content: [{ type: 'text', text: executed.content }],
          details: executed.metadata ?? {},
        };
      },
    }));

    const historyMessages: AgentMessage[] = toPiMessages(request.history ?? []);
    const promptMessages: AgentMessage[] = toPiMessages([
      {
        role: 'user',
        content: request.input,
        ...(request.attachments && request.attachments.length > 0 ? { attachments: request.attachments } : {}),
      },
    ]);

    const initialModel = buildPiModel(this.options.route, {
      hasImages: contextHasImages({
        systemPrompt: '',
        messages: [...historyMessages, ...promptMessages].filter(
          (m): m is PiMessage => m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult',
        ),
      }),
    });

    const onPayload = buildOnPayload(
      this.options.route,
      request.reasoningEffort,
      request.thinkingBudgetTokens,
    );

    const streamFn: StreamFn = this.customInvoker
      ? createInvokerStreamFn(this.customInvoker, this.options.route, request)
      : (_model, llmContext, streamOptions) => {
          const dynamicModel = buildPiModel(this.options.route, {
            hasImages: contextHasImages(llmContext),
          });
          const mappedToolChoice = mapToolChoice(
            this.options.route,
            request.toolChoice,
            llmContext.tools?.length ?? 0,
          );
          return piStream(dynamicModel, llmContext, {
            apiKey: this.options.route.apiKey,
            maxTokens: request.maxTokens ?? this.options.route.maxTokens ?? 4_096,
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(this.options.route.headers ? { headers: this.options.route.headers } : {}),
            ...(mappedToolChoice !== undefined ? { toolChoice: mappedToolChoice } : {}),
            ...(onPayload ? { onPayload } : {}),
            signal: streamOptions?.signal ?? loopSignal,
          });
        };

    let turns = 0;
    let totalToolCalls = 0;
    let turnToolCalls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let finalText = '';
    let finalThinking = '';
    let stopReason: HarnessStopReason = 'completed';

    const agentContext: AgentContext = {
      systemPrompt: request.systemPrompt ?? '',
      messages: historyMessages,
      ...(agentTools.length > 0 ? { tools: agentTools } : {}),
    };

    try {
      if (loopSignal.aborted) {
        throw markAborted();
      }
      await emitter.emit({ type: 'run.started', harnessId: this.capabilities.id });

      const newMessages = await raceWithAbort(
        runAgentLoop(
          promptMessages,
          agentContext,
          {
            model: initialModel,
            apiKey: this.options.route.apiKey,
            convertToLlm: (msgs) =>
              msgs.filter(
                (m): m is PiMessage =>
                  m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult',
              ),
            toolExecution: request.parallelToolCalls ? 'parallel' : 'sequential',
            beforeToolCall: async ({ toolCall }, toolSignal) => {
              const effectiveSignal = toolSignal ?? loopSignal;
              if (effectiveSignal.aborted) {
                markAborted();
                return { block: true, reason: 'Execution aborted' };
              }
              if (
                maxToolCallsPerTurn !== undefined &&
                maxToolCallsPerTurn > 0 &&
                turnToolCalls >= maxToolCallsPerTurn
              ) {
                return {
                  block: true,
                  reason: `Exceeded maxToolCallsPerTurn limit (${maxToolCallsPerTurn})`,
                };
              }
              if (totalToolCalls >= maxToolCalls) {
                terminalError = new HarnixError(
                  'BUDGET_EXHAUSTED',
                  `Exceeded maxToolCalls limit (${maxToolCalls})`,
                );
                loopAbort.abort(terminalError);
                return { block: true, reason: terminalError.message };
              }

              totalToolCalls += 1;
              turnToolCalls += 1;

              const permRequest: PermissionRequest = {
                requestId: `${runId}_perm_${totalToolCalls}`,
                toolName: toolCall.name,
                title: `Execute tool ${toolCall.name}`,
                input: toolCall.arguments,
              };
              await emitter.emit({ type: 'permission.requested', request: permRequest });
              const decision = await raceWithAbort(
                Promise.resolve(onPermission(permRequest, effectiveSignal)),
                effectiveSignal,
                markAborted,
              );
              if (effectiveSignal.aborted) {
                markAborted();
                return { block: true, reason: decision.reason || 'Execution aborted' };
              }
              await emitter.emit({
                type: 'permission.resolved',
                requestId: permRequest.requestId,
                decision,
              });
              if (decision.outcome !== 'allow') {
                if (decision.outcome === 'cancel') {
                  markAborted();
                  loopAbort.abort(terminalError);
                }
                return {
                  block: true,
                  reason: decision.reason || `Tool '${toolCall.name}' execution ${decision.outcome}`,
                };
              }

              await emitter.emit({
                type: 'tool.started',
                toolCallId: toolCall.id,
                toolName: toolCall.name,
                input: toolCall.arguments,
              });
              return undefined;
            },
            afterToolCall: async (_ctx, toolSignal) => {
              if ((toolSignal ?? loopSignal).aborted || terminalError) {
                if ((toolSignal ?? loopSignal).aborted) {
                  markAborted();
                }
                return { terminate: true };
              }
              return undefined;
            },
            shouldStopAfterTurn: ({ message, toolResults }) => {
              if (loopSignal.aborted) {
                markAborted();
                return true;
              }
              if (terminalError) return true;
              if (request.limits?.maxTokens !== undefined && totalTokens >= request.limits.maxTokens) {
                stopReason = 'max_tokens';
                return true;
              }
              if (toolResults.length === 0) {
                stopReason = message.stopReason === 'length' ? 'max_tokens' : 'completed';
                return true;
              }
              if (turns >= maxTurns) {
                stopReason = 'max_turns';
                return true;
              }
              return false;
            },
          },
          async (event: AgentEvent) => {
            if (loopSignal.aborted) return;
            switch (event.type) {
              case 'turn_start':
                turnToolCalls = 0;
                break;
              case 'message_update':
                if (event.assistantMessageEvent.type === 'text_delta') {
                  await emitter.emit({ type: 'text.delta', text: event.assistantMessageEvent.delta });
                } else if (event.assistantMessageEvent.type === 'thinking_delta') {
                  await emitter.emit({
                    type: 'thought.delta',
                    text: event.assistantMessageEvent.delta,
                  });
                }
                break;
              case 'tool_execution_update': {
                const details = event.partialResult?.details as
                  | { title?: string; output?: unknown }
                  | undefined;
                const fallbackText = extractTextFromToolContent(event.partialResult?.content);
                await emitter.emit({
                  type: 'tool.updated',
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  ...(details?.title || fallbackText ? { title: details?.title || fallbackText } : {}),
                  ...(details?.output !== undefined ? { output: details.output } : {}),
                });
                break;
              }
              case 'tool_execution_end':
                await emitter.emit({
                  type: 'tool.completed',
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  content: extractTextFromToolContent(event.result?.content),
                  isError: event.isError,
                });
                break;
              case 'turn_end': {
                const msg = event.message;
                if (msg.role !== 'assistant') break;
                turns += 1;
                if (msg.stopReason === 'error') {
                  terminalError = new HarnixError(
                    'PROVIDER_ERROR',
                    msg.errorMessage ?? 'Pi provider call failed',
                  );
                  break;
                }
                if (msg.stopReason === 'aborted') {
                  markAborted();
                  break;
                }
                inputTokens += msg.usage?.input ?? 0;
                outputTokens += msg.usage?.output ?? 0;
                totalTokens +=
                  msg.usage?.totalTokens ?? (msg.usage?.input ?? 0) + (msg.usage?.output ?? 0);
                finalText = extractTextFromAssistant(msg);
                const turnThinking = extractThinkingFromAssistant(msg);
                if (turnThinking) finalThinking += turnThinking;
                await emitter.emit({
                  type: 'usage.updated',
                  usage: { turns, toolCalls: totalToolCalls, inputTokens, outputTokens, totalTokens },
                });
                break;
              }
              default:
                break;
            }
          },
          loopSignal,
          streamFn,
        ),
        loopSignal,
        markAborted,
      );

      if (loopSignal.aborted) {
        throw markAborted();
      }
      if (terminalError) {
        throw terminalError;
      }

      const result: HarnessRunResult = {
        runId,
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        text: finalText,
        ...(finalThinking ? { thinking: finalThinking } : {}),
        stopReason,
        messages: toHarnessMessages(newMessages),
        usage: { turns, toolCalls: totalToolCalls, inputTokens, outputTokens, totalTokens },
      };
      await emitter.emit({ type: 'run.completed', result });
      return result;
    } catch (error) {
      const harnixError = toHarnixError(error, 'PROVIDER_ERROR');
      await emitter.emit({ type: 'run.failed', error: harnixError });
      throw harnixError;
    } finally {
      externalSignal.removeEventListener('abort', onExternalAbort);
      cleanup();
    }
  }

  stream(request: HarnessRunRequest, options?: HarnessRunOptions): AsyncIterable<HarnessEvent> {
    return streamFromRun(request, options, (req, opts) => this.run(req, opts));
  }

  async createSession(options?: HarnessSessionOptions): Promise<HarnessSession> {
    return new InMemoryHarnessSession(this, options);
  }
}
