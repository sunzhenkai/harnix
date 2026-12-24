import {
  allowAllPermissions,
  combineSignals,
  createRunId,
  createSessionId,
  HarnixError,
  HarnessEventEmitter,
  streamFromRun,
  toHarnixError,
  type Harness,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessLivenessInfo,
  type HarnessMessage,
  type HarnessRunOptions,
  type HarnessRunRequest,
  type HarnessRunResult,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessSessionSendOptions,
  type HarnessStopReason,
  type HarnessToolCall,
  type HarnessToolMessage,
  type HarnessUsage,
} from '@harnix/core';
import {
  AcpClient,
  extractModelsFromConfigOptions,
  spawnAcpProcess,
  withAcpAuthFallback,
  type AcpAgentSpawnConfig,
  type AcpEndpoint,
  type AcpSessionModelsState,
} from './client.js';
import type { AcpDecodedEvent } from './events.js';

export interface AcpHarnessOptions {
  readonly agent: AcpAgentSpawnConfig;
  readonly maxConcurrentSessions?: number;
  readonly restartOnPreTokenFailure?: boolean;
  readonly endpointFactory?: (config: AcpAgentSpawnConfig) => AcpEndpoint;
}

const DEFAULT_MAX_CONCURRENT_SESSIONS = 4;

interface AcpConnectionState {
  readonly client: AcpClient;
  readonly remoteSessionId: string;
  historyReplayed: boolean;
  models: AcpSessionModelsState;
}

function formatHistoryPrompt(
  systemPrompt: string | undefined,
  history: readonly HarnessMessage[] | undefined,
  input: string,
): string {
  const parts: string[] = [];
  if (systemPrompt) {
    parts.push(`[System Instructions]\n${systemPrompt}`);
  }
  if (history && history.length > 0) {
    const lines = history.map((m) => {
      if (m.role === 'user' && !m.content.trim() && m.attachments && m.attachments.length > 0) {
        return `USER: [${m.attachments.length} image attachment(s)]`;
      }
      return `${m.role.toUpperCase()}: ${m.content}`;
    });
    parts.push(`[Conversation History]\n${lines.join('\n')}`);
  }
  if (parts.length === 0) return input;
  parts.push(input.trim() ? `[Current User Message]\n${input}` : '[Current User Message]');
  return parts.join('\n\n');
}

function mapAcpStopReason(raw: string): HarnessStopReason {
  if (raw === 'max_tokens') return 'max_tokens';
  if (raw === 'max_turn_requests') return 'max_turns';
  if (raw === 'cancelled') return 'cancelled';
  return 'completed';
}

/**
 * Harness adapter that connects any ACP (Agent Client Protocol) compatible Agent over stdio JSON-RPC 2.0.
 */
export class AcpHarness implements Harness {
  readonly capabilities: HarnessCapabilities = {
    id: 'acp',
    name: 'Harnix ACP Adapter',
    version: '0.1.0',
    supported: ['streaming', 'thinking', 'tools', 'sessions', 'cancellation', 'permissions', 'plan'],
  };

  private readonly endpointFactory: (config: AcpAgentSpawnConfig) => AcpEndpoint;
  private readonly maxConcurrentSessions: number;
  private readonly restartOnPreTokenFailure: boolean;
  private readonly connections = new Map<string, AcpConnectionState>();

  constructor(private readonly options: AcpHarnessOptions) {
    this.endpointFactory = options.endpointFactory ?? spawnAcpProcess;
    this.maxConcurrentSessions =
      options.maxConcurrentSessions && options.maxConcurrentSessions > 0
        ? options.maxConcurrentSessions
        : DEFAULT_MAX_CONCURRENT_SESSIONS;
    this.restartOnPreTokenFailure = options.restartOnPreTokenFailure ?? true;
  }

  hasSessionCapacity(sessionId?: string): boolean {
    if (sessionId && this.connections.has(sessionId)) return true;
    return this.connections.size < this.maxConcurrentSessions;
  }

  getRemoteSessionId(sessionId: string): string | undefined {
    return this.connections.get(sessionId)?.remoteSessionId;
  }

  listSessionIds(): readonly string[] {
    return [...this.connections.keys()];
  }

  getSessionModels(sessionId: string): AcpSessionModelsState | undefined {
    return this.connections.get(sessionId)?.models;
  }

  getCachedModels(): AcpSessionModelsState | undefined {
    for (const conn of this.connections.values()) {
      if (conn.client.isAlive() && (conn.models.availableModels.length > 0 || conn.models.currentModelId)) {
        return conn.models;
      }
    }
    return undefined;
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<AcpSessionModelsState | null> {
    const conn = this.connections.get(sessionId);
    if (!conn || !conn.client.isAlive()) return null;
    return this.applyModelToConnection(conn, modelId, signal);
  }

  private async applyModelToConnection(
    conn: AcpConnectionState,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<AcpSessionModelsState> {
    const trimmed = modelId.trim();
    if (!trimmed) return conn.models;

    let nextFromConfig: AcpSessionModelsState | null = null;
    if (conn.models.source === 'config_option' && conn.models.configId) {
      try {
        const res = await conn.client.setConfigOption(
          conn.remoteSessionId,
          conn.models.configId,
          trimmed,
          signal,
        );
        nextFromConfig = res.models;
      } catch {
        await conn.client.setModel(conn.remoteSessionId, trimmed, signal);
      }
    } else {
      try {
        await conn.client.setModel(conn.remoteSessionId, trimmed, signal);
      } catch (err) {
        if (conn.models.source === 'none') {
          const res = await conn.client.setConfigOption(conn.remoteSessionId, 'model', trimmed, signal);
          nextFromConfig = res.models;
        } else {
          throw err;
        }
      }
    }

    if (nextFromConfig && nextFromConfig.availableModels.length > 0) {
      conn.models = {
        ...nextFromConfig,
        currentModelId: nextFromConfig.currentModelId ?? trimmed,
      };
    } else {
      conn.models = {
        ...conn.models,
        currentModelId: trimmed,
      };
    }
    return conn.models;
  }

  async run(request: HarnessRunRequest, runOptions: HarnessRunOptions = {}): Promise<HarnessRunResult> {
    if (!request.input.trim() && !(request.attachments && request.attachments.length > 0)) {
      throw new HarnixError('INVALID_REQUEST', 'HarnessRunRequest.input must not be empty');
    }

    const runId = request.runId ?? createRunId('acp');
    const emitter = new HarnessEventEmitter(runId, request.sessionId, runOptions.onEvent);
    const rawTimeoutMs = request.limits?.timeoutMs ?? this.options.agent.promptTimeoutMs;
    const effectiveTimeoutMs =
      rawTimeoutMs !== undefined && rawTimeoutMs > 0 ? rawTimeoutMs : undefined;
    const { signal, cleanup } = combineSignals(runOptions.signal, effectiveTimeoutMs);
    const runStartedAt = Date.now();
    let totalToolCalls = 0;

    const ephemeral = request.sessionId === undefined;
    let conn: AcpConnectionState | undefined;

    try {
      await emitter.emit({ type: 'run.started', harnessId: this.capabilities.id });

      const targetCwd = request.cwd ?? this.options.agent.cwd;
      const requestedAcpSessionId =
        typeof request.metadata?.['acpSessionId'] === 'string' && request.metadata['acpSessionId'].trim()
          ? request.metadata['acpSessionId'].trim()
          : undefined;
      const requestedModel =
        typeof request.metadata?.['acpModel'] === 'string' && request.metadata['acpModel'].trim()
          ? request.metadata['acpModel'].trim()
          : '';
      const runAttempt = async (): Promise<{
        text: string;
        thinking: string;
        usage: HarnessUsage;
        rawStopReason: string;
        hasToken: boolean;
        toolCalls: HarnessToolCall[];
        toolMessages: HarnessToolMessage[];
      }> => {
        conn = request.sessionId
          ? await this.getOrCreateConnection(request.sessionId, targetCwd, signal, requestedAcpSessionId)
          : await this.openConnection(targetCwd, signal, requestedAcpSessionId);

        await emitter.emit({
          type: 'agent.session_bound',
          remoteSessionId: conn.remoteSessionId,
        });

        if (requestedModel && requestedModel !== conn.models.currentModelId) {
          await this.applyModelToConnection(conn, requestedModel, signal);
        }

        const promptText = conn.historyReplayed
          ? request.input
          : formatHistoryPrompt(request.systemPrompt, request.history, request.input);
        conn.historyReplayed = true;

        let text = '';
        let thinking = '';
        let hasToken = false;
        let usage: HarnessUsage = { turns: 1, toolCalls: 0 };
        const toolCalls: HarnessToolCall[] = [];
        const toolMessages: HarnessToolMessage[] = [];
        const pendingEvents: Promise<unknown>[] = [];

        const enqueueEmit = (p: Promise<unknown>) => {
          pendingEvents.push(p);
        };

        const onAcpEvent = (event: AcpDecodedEvent) => {
          if (event.kind === 'message' && event.text) {
            hasToken = true;
            text += event.text;
            enqueueEmit(emitter.emit({ type: 'text.delta', text: event.text }));
          } else if (event.kind === 'thought' && event.text) {
            thinking += event.text;
            enqueueEmit(emitter.emit({ type: 'thought.delta', text: event.text }));
          } else if (event.kind === 'tool_call') {
            totalToolCalls += 1;
            usage = { ...usage, toolCalls: (usage.toolCalls ?? 0) + 1 };
            const args =
              event.toolRawInput && typeof event.toolRawInput === 'object' && !Array.isArray(event.toolRawInput)
                ? (event.toolRawInput as Record<string, unknown>)
                : {};
            toolCalls.push({
              id: event.toolCallId || `tc_${toolCalls.length + 1}`,
              name: event.toolName,
              arguments: args,
            });
            enqueueEmit(
              emitter.emit({
                type: 'tool.started',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                title: event.toolTitle || undefined,
                input: event.toolRawInput,
              }),
            );
          } else if (event.kind === 'tool_call_update') {
            if (event.toolStatus === 'completed' || event.toolStatus === 'failed') {
              const output =
                typeof event.toolRawOutput === 'string'
                  ? event.toolRawOutput
                  : event.toolRawOutput !== undefined
                    ? JSON.stringify(event.toolRawOutput)
                    : event.toolStatus;
              toolMessages.push({
                role: 'tool',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                content: output,
                ...(event.toolStatus === 'failed' ? { isError: true } : {}),
              });
              enqueueEmit(
                emitter.emit({
                  type: 'tool.completed',
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  content: output,
                  isError: event.toolStatus === 'failed',
                }),
              );
            } else {
              enqueueEmit(
                emitter.emit({
                  type: 'tool.updated',
                  toolCallId: event.toolCallId,
                  toolName: event.toolName,
                  status: event.toolStatus || undefined,
                  title: event.toolTitle || undefined,
                  output: event.toolRawOutput,
                }),
              );
            }
          } else if (event.kind === 'plan') {
            enqueueEmit(emitter.emit({ type: 'plan.updated', entries: event.plan }));
          } else if (event.kind === 'usage' && event.usage) {
            usage = { ...usage, ...event.usage };
            enqueueEmit(emitter.emit({ type: 'usage.updated', usage }));
          } else if (event.kind === 'available_commands') {
            enqueueEmit(emitter.emit({ type: 'agent.commands_updated', commands: event.commands ?? [] }));
          } else if (event.kind === 'current_mode') {
            enqueueEmit(emitter.emit({ type: 'agent.mode_updated', modeId: event.modeId ?? '' }));
          } else if (event.kind === 'config_options') {
            const parsedModels = extractModelsFromConfigOptions(event.configOptions ?? []);
            if (parsedModels && conn) {
              conn.models = parsedModels;
            }
            enqueueEmit(emitter.emit({ type: 'agent.config_updated', options: event.configOptions ?? [] }));
          }
        };

        const onPermission = async (
          permReq: Parameters<NonNullable<HarnessRunOptions['onPermission']>>[0],
          permSignal: AbortSignal,
        ) => {
          await emitter.emit({ type: 'permission.requested', request: permReq });
          const handler = runOptions.onPermission ?? allowAllPermissions;
          const decision = await handler(permReq, permSignal);
          await emitter.emit({
            type: 'permission.resolved',
            requestId: permReq.requestId,
            decision,
          });
          return decision;
        };

        const onLiveness = (liveness: HarnessLivenessInfo) => {
          enqueueEmit(emitter.emit({ type: 'agent.liveness', liveness }));
        };

        try {
          const rawStopReason = await conn.client.prompt(
            conn.remoteSessionId,
            promptText,
            { onEvent: onAcpEvent, onPermission, onLiveness },
            signal,
            request.attachments,
          );
          await Promise.all(pendingEvents);
          return { text, thinking, usage, rawStopReason, hasToken, toolCalls, toolMessages };
        } catch (err) {
          await Promise.all(pendingEvents).catch(() => {});
          if (hasToken) {
            throw Object.assign(new Error('__POST_TOKEN_ERR__'), { cause: err });
          }
          throw err;
        }
      };

      let outcome: Awaited<ReturnType<typeof runAttempt>>;
      try {
        outcome = await runAttempt();
      } catch (firstErr) {
        if (firstErr instanceof Error && firstErr.message === '__POST_TOKEN_ERR__') {
          throw firstErr.cause;
        }
        if (this.restartOnPreTokenFailure && request.sessionId && !signal.aborted) {
          runOptions.onDebug?.({
            step: 'acp_turn',
            phase: 'acp_process_restart',
            message: 'ACP process restarted after pre-token failure',
            payload: { error: firstErr instanceof Error ? firstErr.message : String(firstErr) },
          });
          await this.closeSession(request.sessionId).catch(() => {});
          outcome = await runAttempt().catch((retryErr) => {
            if (retryErr instanceof Error && retryErr.message === '__POST_TOKEN_ERR__') {
              throw retryErr.cause;
            }
            throw retryErr;
          });
        } else {
          throw firstErr;
        }
      }

      const messages: HarnessMessage[] = [
        {
          role: 'user',
          content: request.input,
          ...(request.attachments && request.attachments.length > 0
            ? { attachments: request.attachments }
            : {}),
        },
        ...(outcome.toolCalls.length > 0
          ? [{ role: 'assistant' as const, content: '', toolCalls: outcome.toolCalls }]
          : []),
        ...outcome.toolMessages,
        {
          role: 'assistant',
          content: outcome.text,
          ...(outcome.thinking ? { thinking: outcome.thinking } : {}),
        },
      ];

      const result: HarnessRunResult = {
        runId,
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        text: outcome.text,
        ...(outcome.thinking ? { thinking: outcome.thinking } : {}),
        stopReason: mapAcpStopReason(outcome.rawStopReason),
        messages,
        usage: outcome.usage,
        ...(conn
          ? {
              metadata: {
                acpSessionId: conn.remoteSessionId,
                ...(conn.models.availableModels.length > 0 || conn.models.currentModelId
                  ? { acpModels: conn.models }
                  : {}),
              },
            }
          : {}),
      };
      await emitter.emit({ type: 'run.completed', result });
      return result;
    } catch (error) {
      const baseError = toHarnixError(error, 'ACP_PROCESS_ERROR');
      const isTotalTimeout =
        baseError.code === 'TIMEOUT' &&
        effectiveTimeoutMs !== undefined &&
        baseError.message.includes(`exceeded timeout of ${effectiveTimeoutMs}ms`);
      const enrichedDetails: Record<string, unknown> = {
        ...(baseError.details ?? {}),
        elapsedMs: Math.max(0, Date.now() - runStartedAt),
        toolCalls: totalToolCalls,
        ...(conn?.remoteSessionId ? { acpSessionId: conn.remoteSessionId } : {}),
        ...(isTotalTimeout ? { timeoutKind: 'prompt_total', timeoutMs: effectiveTimeoutMs } : {}),
      };
      const harnixError = new HarnixError(
        baseError.code,
        isTotalTimeout
          ? `ACP prompt exceeded total timeout of ${effectiveTimeoutMs}ms`
          : baseError.message,
        {
          retryable: baseError.retryable,
          details: enrichedDetails,
          cause: baseError.cause ?? error,
        },
      );
      await emitter.emit({ type: 'run.failed', error: harnixError });
      if (request.sessionId) {
        await this.closeSession(request.sessionId).catch(() => {});
      }
      throw harnixError;
    } finally {
      cleanup();
      if (ephemeral && conn) {
        await conn.client.close().catch(() => {});
      }
    }
  }

  stream(request: HarnessRunRequest, options?: HarnessRunOptions): AsyncIterable<HarnessEvent> {
    return streamFromRun(request, options, (req, opts) => this.run(req, opts));
  }

  async createSession(options: HarnessSessionOptions = {}): Promise<HarnessSession> {
    const sessionId = options.sessionId ?? createSessionId('acp');
    const history: HarnessMessage[] = [];
    let closed = false;

    const ensureOpen = () => {
      if (closed) {
        throw new HarnixError('INVALID_REQUEST', `ACP session '${sessionId}' is already closed`);
      }
    };

    return {
      id: sessionId,
      send: async (input, runOptions?: HarnessSessionSendOptions) => {
        ensureOpen();
        const result = await this.run(
          {
            sessionId,
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            input,
            ...(runOptions?.attachments !== undefined ? { attachments: runOptions.attachments } : {}),
            systemPrompt: options.systemPrompt,
            tools: options.tools,
            metadata: options.metadata,
          },
          runOptions,
        );
        history.push(...result.messages);
        return result;
      },
      stream: async function* (
        this: AcpHarness,
        input: string,
        runOptions?: HarnessSessionSendOptions,
      ): AsyncIterable<HarnessEvent> {
        ensureOpen();
        let completed: HarnessRunResult | undefined;
        for await (const ev of this.stream(
          {
            sessionId,
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
            input,
            ...(runOptions?.attachments !== undefined ? { attachments: runOptions.attachments } : {}),
            systemPrompt: options.systemPrompt,
            tools: options.tools,
            metadata: options.metadata,
          },
          runOptions,
        )) {
          if (ev.type === 'run.completed') completed = ev.result;
          yield ev;
        }
        if (completed) history.push(...completed.messages);
      }.bind(this),
      history: () => [...history],
      close: async () => {
        closed = true;
        await this.closeSession(sessionId);
      },
    };
  }

  async close(): Promise<void> {
    const entries = [...this.connections.entries()];
    this.connections.clear();
    await Promise.all(entries.map(([, conn]) => conn.client.close().catch(() => {})));
  }

  async closeSession(sessionId: string): Promise<void> {
    const conn = this.connections.get(sessionId);
    if (!conn) return;
    this.connections.delete(sessionId);
    await conn.client.close();
  }

  private async getOrCreateConnection(
    sessionId: string,
    cwd: string | undefined,
    signal: AbortSignal,
    resumeAcpSessionId?: string,
  ): Promise<AcpConnectionState> {
    const existing = this.connections.get(sessionId);
    if (existing) {
      if (existing.client.isAlive()) return existing;
      this.connections.delete(sessionId);
      await existing.client.close().catch(() => {});
    }
    if (this.connections.size >= this.maxConcurrentSessions) {
      throw new HarnixError('BUDGET_EXHAUSTED', 'ACP agent concurrency limit reached', {
        retryable: true,
        details: { code: 'concurrency_limit', maxConcurrentSessions: this.maxConcurrentSessions },
      });
    }
    const created = await this.openConnection(cwd, signal, resumeAcpSessionId);
    this.connections.set(sessionId, created);
    return created;
  }

  private async openConnection(
    cwd: string | undefined,
    signal: AbortSignal,
    resumeAcpSessionId?: string,
  ): Promise<AcpConnectionState> {
    const spawnCfg: AcpAgentSpawnConfig = {
      ...this.options.agent,
      ...(cwd !== undefined ? { cwd } : {}),
    };
    const endpoint = this.endpointFactory(spawnCfg);
    const client = new AcpClient(endpoint, {
      idleTimeoutMs: this.options.agent.idleTimeoutMs,
      ...(this.options.agent.idleTimeoutAction !== undefined
        ? { idleTimeoutAction: this.options.agent.idleTimeoutAction }
        : {}),
      clientInfo: this.options.agent.clientInfo,
      maxLineBytes: this.options.agent.maxLineBytes,
    });
    const { signal: initSignal, cleanup: cleanupInit } = combineSignals(
      signal,
      this.options.agent.initTimeoutMs,
    );
    try {
      const initResult = await client.initialize(initSignal);
      const targetCwd = cwd ?? process.cwd();
      const mcpServers = this.options.agent.mcpServers ?? [];
      const supportsLoadSession = initResult.agentCapabilities?.['loadSession'] === true;

      if (resumeAcpSessionId && supportsLoadSession) {
        try {
          const loaded = await withAcpAuthFallback(
            client,
            initResult,
            () => client.loadSessionWithInfo(resumeAcpSessionId, targetCwd, mcpServers, initSignal),
            initSignal,
          );
          return {
            client,
            remoteSessionId: resumeAcpSessionId,
            historyReplayed: true,
            models: loaded.models,
          };
        } catch {
          // Fall back to opening a fresh ACP session and replaying history
        }
      }

      const initInfo = await withAcpAuthFallback(
        client,
        initResult,
        () => client.newSessionWithInfo(targetCwd, mcpServers, initSignal),
        initSignal,
      );
      return {
        client,
        remoteSessionId: initInfo.sessionId,
        historyReplayed: false,
        models: initInfo.models,
      };
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    } finally {
      cleanupInit();
    }
  }
}
