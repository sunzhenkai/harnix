import type { HarnessEvent } from './events.js';

export type HarnessCapability =
  | 'streaming'
  | 'thinking'
  | 'tools'
  | 'sessions'
  | 'cancellation'
  | 'permissions'
  | 'plan';

export interface HarnessCapabilities {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly supported: readonly HarnessCapability[];
}

export type HarnessReasoningEffort = 'low' | 'medium' | 'high';

export interface HarnessAttachment {
  readonly kind: 'image';
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly name?: string;
}

export interface HarnessToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface HarnessSystemMessage {
  readonly role: 'system';
  readonly content: string;
}

export interface HarnessUserMessage {
  readonly role: 'user';
  readonly content: string;
  readonly attachments?: readonly HarnessAttachment[];
}

export interface HarnessAssistantMessage {
  readonly role: 'assistant';
  readonly content: string;
  readonly thinking?: string;
  readonly thinkingSignature?: string;
  readonly toolCalls?: readonly HarnessToolCall[];
}

export interface HarnessToolMessage {
  readonly role: 'tool';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: string;
  readonly isError?: boolean;
}

export type HarnessMessage =
  | HarnessSystemMessage
  | HarnessUserMessage
  | HarnessAssistantMessage
  | HarnessToolMessage;

export interface HarnessToolResult {
  readonly content: string;
  readonly isError?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface HarnessToolContext {
  readonly runId: string;
  readonly sessionId?: string;
  readonly signal: AbortSignal;
  readonly emitUpdate?: (message: string, data?: unknown) => Promise<void> | void;
}

export interface HarnessTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, context: HarnessToolContext): Promise<HarnessToolResult> | HarnessToolResult;
}

export interface PermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'other';
}

export interface PermissionRequest {
  readonly requestId: string;
  readonly toolName: string;
  readonly toolKind?: string;
  readonly title?: string;
  readonly input?: unknown;
  readonly options?: readonly PermissionOption[];
}

export interface PermissionDecision {
  readonly outcome: 'allow' | 'deny' | 'cancel';
  readonly optionId?: string;
  readonly reason?: string;
}

export type PermissionHandler = (
  request: PermissionRequest,
  signal: AbortSignal,
) => Promise<PermissionDecision> | PermissionDecision;

export interface HarnessSlashCommand {
  readonly name: string;
  readonly description?: string;
  readonly inputHint?: string;
}

export interface HarnessPlanEntry {
  readonly content: string;
  readonly priority?: string;
  readonly status: string;
}

export interface HarnessUsage {
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export type HarnessLivenessStatus = 'active' | 'waiting_tool' | 'process_active' | 'suspected_stuck';

export interface HarnessProcessNodeSummary {
  readonly pid: number;
  readonly ppid?: number;
  readonly command: string;
  readonly state?: string;
  readonly wchan?: string;
  readonly stdinTty?: string;
  readonly waitingForInput?: boolean;
}

export interface HarnessLivenessInfo {
  readonly status: HarnessLivenessStatus;
  readonly silentMs: number;
  readonly elapsedMs?: number;
  readonly processAlive: boolean;
  readonly activeTools?: readonly string[];
  readonly childProcessCount?: number;
  readonly cpuActive?: boolean;
  readonly childCpuActive?: boolean;
  readonly stderrActive?: boolean;
  readonly stderrTail?: string;
  readonly waitingForInput?: boolean;
  readonly blockedChildren?: readonly HarnessProcessNodeSummary[];
  readonly message?: string;
}

export interface HarnessRunLimits {
  readonly maxTurns?: number;
  readonly maxToolCalls?: number;
  readonly maxToolCallsPerTurn?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
}

export type HarnessToolChoice = 'auto' | 'required' | 'none';

export interface HarnessRunRequest {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly input: string;
  readonly attachments?: readonly HarnessAttachment[];
  readonly systemPrompt?: string;
  readonly history?: readonly HarnessMessage[];
  readonly tools?: readonly HarnessTool[];
  readonly limits?: HarnessRunLimits;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly toolChoice?: HarnessToolChoice;
  readonly reasoningEffort?: HarnessReasoningEffort;
  readonly thinkingBudgetTokens?: number;
  readonly parallelToolCalls?: boolean;
  readonly metadata?: Record<string, unknown>;
}

export interface HarnessDebugEvent {
  readonly step: string;
  readonly phase: string;
  readonly message: string;
  readonly payload?: Record<string, unknown>;
}

export type HarnessEventListener = (event: HarnessEvent) => void | Promise<void>;
export type HarnessDebugListener = (event: HarnessDebugEvent) => void;

export interface HarnessRunOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: HarnessEventListener;
  readonly onPermission?: PermissionHandler;
  readonly onDebug?: HarnessDebugListener;
}

export type HarnessStopReason =
  | 'completed'
  | 'tool_calls'
  | 'max_turns'
  | 'max_tokens'
  | 'cancelled'
  | 'paused'
  | 'error';

export interface HarnessRunResult {
  readonly runId: string;
  readonly sessionId?: string;
  readonly text: string;
  readonly thinking?: string;
  readonly stopReason: HarnessStopReason;
  readonly messages: readonly HarnessMessage[];
  readonly usage: HarnessUsage;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface HarnessSessionOptions {
  readonly sessionId?: string;
  readonly systemPrompt?: string;
  readonly cwd?: string;
  readonly tools?: readonly HarnessTool[];
  readonly metadata?: Record<string, unknown>;
}

export interface HarnessSessionSendOptions extends HarnessRunOptions {
  readonly attachments?: readonly HarnessAttachment[];
}

export interface HarnessSession {
  readonly id: string;
  send(input: string, options?: HarnessSessionSendOptions): Promise<HarnessRunResult>;
  stream(input: string, options?: HarnessSessionSendOptions): AsyncIterable<HarnessEvent>;
  history(): readonly HarnessMessage[];
  close(): Promise<void>;
}

/**
 * Unified Agent Harness interface implemented by Native, Pi, and ACP adapters.
 */
export interface Harness {
  readonly capabilities: HarnessCapabilities;
  run(request: HarnessRunRequest, options?: HarnessRunOptions): Promise<HarnessRunResult>;
  stream(request: HarnessRunRequest, options?: HarnessRunOptions): AsyncIterable<HarnessEvent>;
  createSession?(options?: HarnessSessionOptions): Promise<HarnessSession>;
  close?(): Promise<void>;
}
