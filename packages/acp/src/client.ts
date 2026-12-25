import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import {
  allowAllPermissions,
  combineSignals,
  HarnixError,
  type AcpIdleTimeoutAction,
  type HarnessAttachment,
  type HarnessLivenessInfo,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
} from '@harnix/core';
import { decodePermissionRequest, decodeSessionUpdate, type AcpDecodedEvent } from './events.js';
import { JsonRpcConn, type JsonRpcStreamEndpoint } from './jsonrpc.js';
import {
  collectDescendantProcessTargets,
  createProcessLivenessProbe,
  evaluateProcessActivity,
  isProcessTargetAlive,
  terminateProcessTree,
  type AcpProcessSample,
  type DescendantProcessTarget,
} from './liveness.js';

export interface AcpAgentSpawnConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly envPassthrough?: readonly string[];
  readonly cwd?: string;
  readonly mcpServers?: readonly unknown[];
  readonly initTimeoutMs?: number;
  readonly promptTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly idleTimeoutAction?: AcpIdleTimeoutAction;
  readonly maxLineBytes?: number;
  readonly clientInfo?: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
}

export interface AcpAuthMethod {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities?: Record<string, unknown>;
  readonly agentInfo?: { readonly name: string; readonly version: string };
  readonly authMethods?: readonly AcpAuthMethod[];
}

export interface AcpModelOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly group?: string;
}

export interface AcpSessionModelsState {
  readonly currentModelId?: string;
  readonly availableModels: readonly AcpModelOption[];
  readonly source: 'config_option' | 'legacy_models' | 'none';
  readonly configId?: string;
}

export interface AcpSessionInitInfo {
  readonly sessionId: string;
  readonly models: AcpSessionModelsState;
  readonly configOptions?: readonly unknown[];
}

export interface AcpListModelsResult {
  readonly ok: boolean;
  readonly models: AcpSessionModelsState;
  readonly message?: string;
  readonly stderr?: string;
}

function readTrimmedString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function pushUniqueModel(
  seen: Set<string>,
  out: AcpModelOption[],
  option: AcpModelOption,
): void {
  if (!option.id || seen.has(option.id)) return;
  seen.add(option.id);
  out.push(option);
}

/**
 * Extracts selectable model options from ACP `configOptions` payloads (`category === 'model'`).
 */
export function extractModelsFromConfigOptions(
  configOptions: readonly unknown[],
): AcpSessionModelsState | null {
  if (!Array.isArray(configOptions) || configOptions.length === 0) {
    return null;
  }

  const objects = configOptions.filter(
    (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
  );
  const modelOption =
    objects.find((item) => readTrimmedString(item, 'category') === 'model') ??
    objects.find(
      (item) =>
        readTrimmedString(item, 'id') === 'model' &&
        (readTrimmedString(item, 'type') === 'select' || Array.isArray(item['options'])),
    );

  if (!modelOption) return null;

  const configId = readTrimmedString(modelOption, 'id') || 'model';
  const currentModelId = readTrimmedString(modelOption, 'currentValue', 'current_value', 'value') || undefined;
  const rawOptions = Array.isArray(modelOption['options']) ? modelOption['options'] : [];

  const seen = new Set<string>();
  const availableModels: AcpModelOption[] = [];

  for (const entry of rawOptions) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if (Array.isArray(obj['options'])) {
      const groupLabel = readTrimmedString(obj, 'name', 'group', 'label') || undefined;
      for (const sub of obj['options']) {
        if (!sub || typeof sub !== 'object') continue;
        const subObj = sub as Record<string, unknown>;
        const id = readTrimmedString(subObj, 'value', 'id', 'modelId', 'model_id');
        if (!id) continue;
        const name = readTrimmedString(subObj, 'name', 'label') || id;
        const description = readTrimmedString(subObj, 'description') || undefined;
        pushUniqueModel(seen, availableModels, {
          id,
          name,
          ...(description ? { description } : {}),
          ...(groupLabel ? { group: groupLabel } : {}),
        });
      }
      continue;
    }

    const id = readTrimmedString(obj, 'value', 'id', 'modelId', 'model_id');
    if (!id) continue;
    const name = readTrimmedString(obj, 'name', 'label') || id;
    const description = readTrimmedString(obj, 'description') || undefined;
    pushUniqueModel(seen, availableModels, {
      id,
      name,
      ...(description ? { description } : {}),
    });
  }

  if (availableModels.length === 0 && !currentModelId) {
    return null;
  }

  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
    source: 'config_option',
    configId,
  };
}

/**
 * Extracts model metadata from an ACP `session/new` or `session/load` response payload.
 */
export function extractModelsFromSessionPayload(payload: unknown): AcpSessionModelsState {
  if (!payload || typeof payload !== 'object') {
    return { availableModels: [], source: 'none' };
  }
  const obj = payload as Record<string, unknown>;

  if (Array.isArray(obj['configOptions'])) {
    const fromConfig = extractModelsFromConfigOptions(obj['configOptions']);
    if (fromConfig) return fromConfig;
  }

  const rawModels = obj['models'];
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    const modelsObj = rawModels as Record<string, unknown>;
    const currentModelId = readTrimmedString(modelsObj, 'currentModelId', 'current_model_id') || undefined;
    const rawList = Array.isArray(modelsObj['availableModels'])
      ? modelsObj['availableModels']
      : Array.isArray(modelsObj['available_models'])
        ? modelsObj['available_models']
        : [];
    const seen = new Set<string>();
    const availableModels: AcpModelOption[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const itemObj = item as Record<string, unknown>;
      const id = readTrimmedString(itemObj, 'modelId', 'model_id', 'id');
      if (!id) continue;
      const name = readTrimmedString(itemObj, 'name') || id;
      const description = readTrimmedString(itemObj, 'description') || undefined;
      pushUniqueModel(seen, availableModels, {
        id,
        name,
        ...(description ? { description } : {}),
      });
    }
    if (availableModels.length > 0 || currentModelId) {
      return {
        ...(currentModelId ? { currentModelId } : {}),
        availableModels,
        source: 'legacy_models',
      };
    }
  }

  return { availableModels: [], source: 'none' };
}

export interface AcpPromptHandlers {
  readonly onEvent?: (event: AcpDecodedEvent) => void;
  readonly onPermission?: PermissionHandler;
  readonly onLiveness?: (info: HarnessLivenessInfo) => void;
}

export interface AcpEndpoint extends JsonRpcStreamEndpoint {
  close(): Promise<void>;
  stderrTail(): string;
  isAlive?(): boolean;
  probeLiveness?(options?: { readonly baseline?: boolean }): Promise<AcpProcessSample>;
}

function waitWithCancel(ms: number): { promise: Promise<'timeout'>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function buildSpawnEnv(config: AcpAgentSpawnConfig): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  if (!config.envPassthrough) {
    Object.assign(base, process.env);
  } else {
    for (const key of config.envPassthrough) {
      const val = process.env[key];
      if (val !== undefined) base[key] = val;
    }
  }
  return { ...base, ...config.envOverrides, ...config.env };
}

function mergeDescendantTargets(
  first: readonly DescendantProcessTarget[],
  second: readonly DescendantProcessTarget[],
): DescendantProcessTarget[] {
  const byPid = new Map<number, DescendantProcessTarget>();
  for (const item of [...first, ...second]) {
    byPid.set(item.pid, item);
  }
  return [...byPid.values()];
}

async function filterAliveTargets(
  targets: readonly DescendantProcessTarget[],
): Promise<DescendantProcessTarget[]> {
  if (targets.length === 0) return [];
  const checks = await Promise.all(
    targets.map(async (target) => ((await isProcessTargetAlive(target)) ? target : null)),
  );
  return checks.filter((t): t is DescendantProcessTarget => t !== null);
}

async function waitForProcessTreeExit(
  isRootExited: () => boolean,
  targets: readonly DescendantProcessTarget[],
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const aliveTargets = await filterAliveTargets(targets);
    if (isRootExited() && aliveTargets.length === 0) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const finalAlive = await filterAliveTargets(targets);
  return isRootExited() && finalAlive.length === 0;
}

export function spawnAcpProcess(config: AcpAgentSpawnConfig): AcpEndpoint {
  const child: ChildProcess = spawn(config.command, [...(config.args ?? [])], {
    cwd: config.cwd ?? process.cwd(),
    env: buildSpawnEnv(config),
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (!child.stdin || !child.stdout) {
    throw new HarnixError('ACP_PROCESS_ERROR', `Failed to open stdio pipes for ACP command '${config.command}'`);
  }

  let stderrBuf = '';
  let stderrBytes = 0;
  let exited = false;
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4096);
  });
  child.on('error', (err: Error) => {
    exited = true;
    stderrBuf = (stderrBuf + `\nspawn error: ${err.message}`).slice(-4096);
  });

  const waitDone = new Promise<void>((resolve) => {
    child.once('exit', () => {
      exited = true;
      resolve();
    });
    child.once('error', () => {
      exited = true;
      resolve();
    });
  });

  const isAlive = () => !exited && child.exitCode === null && !child.killed;
  const isRootExited = () => exited || child.exitCode !== null;

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderrTail: () => stderrBuf.trim(),
    isAlive,
    probeLiveness: createProcessLivenessProbe(child.pid, {
      isAlive,
      getStderrBytes: () => stderrBytes,
    }),
    close: async () => {
      // Snapshot descendant tree BEFORE ending stdin so setsid()/PTY children that get
      // reparented to PID 1 when the ACP parent exits can still be located and cleaned up.
      const beforeTargets = child.pid
        ? await collectDescendantProcessTargets(child.pid).catch(() => [] as const)
        : ([] as const);

      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      const grace = waitWithCancel(1500);
      await Promise.race([waitDone.then(() => 'done' as const), grace.promise]);
      grace.cancel();

      const afterTargets =
        !isRootExited() && child.pid
          ? await collectDescendantProcessTargets(child.pid).catch(() => [] as const)
          : ([] as const);
      const mergedTargets = mergeDescendantTargets(beforeTargets, afterTargets);
      const survivingTargets = await filterAliveTargets(mergedTargets);

      if (!isRootExited() || survivingTargets.length > 0) {
        await terminateProcessTree(
          !isRootExited() ? child.pid : undefined,
          survivingTargets,
          'SIGTERM',
        );
        const exitedCleanly = await waitForProcessTreeExit(isRootExited, survivingTargets, 1000);
        if (!exitedCleanly) {
          const stillAlive = await filterAliveTargets(survivingTargets);
          await terminateProcessTree(
            !isRootExited() ? child.pid : undefined,
            stillAlive,
            'SIGKILL',
          );
        }
      }
    },
  };
}

export interface AcpProbeResult {
  readonly ok: boolean;
  readonly code: 'ok' | 'cli_not_found' | 'spawn_failed' | 'initialize_failed' | 'protocol_version_unsupported';
  readonly message: string;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly protocolVersion?: number;
  readonly stderr?: string;
}

/**
 * Resolves whether an executable command exists and is executable in PATH or as an explicit path.
 */
export async function lookPath(command: string, pathEnv?: string): Promise<string | null> {
  const value = command.trim();
  if (!value) return null;
  if (value.includes('/') || value.includes(path.sep)) {
    try {
      await access(value, constants.X_OK);
      return value;
    } catch {
      return null;
    }
  }
  const search = pathEnv ?? process.env['PATH'] ?? '';
  for (const dir of search.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, value);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

/**
 * Probes an ACP agent executable by checking PATH, spawning the process, and running `initialize`.
 */
export async function probeAcpAgent(
  config: AcpAgentSpawnConfig,
  signal?: AbortSignal,
): Promise<AcpProbeResult> {
  const pathEnv = config.env?.['PATH'] ?? config.envOverrides?.['PATH'];
  const found = await lookPath(config.command, pathEnv);
  if (!found) {
    return {
      ok: false,
      code: 'cli_not_found',
      message: `Command '${config.command}' not found in PATH`,
    };
  }

  let endpoint: AcpEndpoint;
  try {
    endpoint = spawnAcpProcess(config);
  } catch (error) {
    return {
      ok: false,
      code: 'spawn_failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const timeoutMs = Math.min(config.initTimeoutMs ?? 30_000, 15_000);
  const { signal: initSignal, cleanup } = combineSignals(signal, timeoutMs);
  const client = new AcpClient(endpoint, {
    idleTimeoutMs: config.idleTimeoutMs,
    clientInfo: config.clientInfo,
    maxLineBytes: config.maxLineBytes,
  });

  try {
    const init = await client.initialize(initSignal);
    return {
      ok: true,
      code: 'ok',
      message: 'Connected',
      agentName: init.agentInfo?.name,
      agentVersion: init.agentInfo?.version,
      protocolVersion: init.protocolVersion,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const stderr = endpoint.stderrTail();
    const isProto =
      error instanceof HarnixError && error.code === 'ACP_PROTOCOL_ERROR' && msg.includes('protocolVersion');
    return {
      ok: false,
      code: isProto ? 'protocol_version_unsupported' : 'initialize_failed',
      message: stderr && !msg.includes(stderr) ? `${msg}: ${stderr}` : msg,
      ...(stderr ? { stderr } : {}),
    };
  } finally {
    cleanup();
    await client.close().catch(() => {});
  }
}

/**
 * Spawns an ACP agent briefly, opens a session, and reads available/current models.
 */
export async function listAcpAgentModels(
  config: AcpAgentSpawnConfig,
  signal?: AbortSignal,
): Promise<AcpListModelsResult> {
  const pathEnv = config.env?.['PATH'] ?? config.envOverrides?.['PATH'];
  const found = await lookPath(config.command, pathEnv);
  if (!found) {
    return {
      ok: false,
      models: { availableModels: [], source: 'none' },
      message: `Command '${config.command}' not found in PATH`,
    };
  }

  let endpoint: AcpEndpoint;
  try {
    endpoint = spawnAcpProcess(config);
  } catch (error) {
    return {
      ok: false,
      models: { availableModels: [], source: 'none' },
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const timeoutMs = Math.min(config.initTimeoutMs ?? 30_000, 20_000);
  const { signal: initSignal, cleanup } = combineSignals(signal, timeoutMs);
  const client = new AcpClient(endpoint, {
    idleTimeoutMs: config.idleTimeoutMs,
    clientInfo: config.clientInfo,
    maxLineBytes: config.maxLineBytes,
  });

  try {
    const initResult = await client.initialize(initSignal);
    const info = await withAcpAuthFallback(
      client,
      initResult,
      () =>
        client.newSessionWithInfo(
          config.cwd ?? process.cwd(),
          config.mcpServers ?? [],
          initSignal,
        ),
      initSignal,
    );
    return {
      ok: true,
      models: info.models,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const stderr = endpoint.stderrTail();
    return {
      ok: false,
      models: { availableModels: [], source: 'none' },
      message: stderr && !msg.includes(stderr) ? `${msg}: ${stderr}` : msg,
      ...(stderr ? { stderr } : {}),
    };
  } finally {
    cleanup();
    await client.close().catch(() => {});
  }
}

export function isAcpAuthRequiredError(error: unknown): boolean {
  if (!(error instanceof HarnixError) || error.code !== 'ACP_PROTOCOL_ERROR') {
    return false;
  }
  const rpcCode = (error.details as { rpcCode?: unknown } | undefined)?.rpcCode;
  if (rpcCode === -32000) return true;
  return /auth(?:entication)?\s*required|call authenticate/i.test(error.message);
}

export function firstAcpAuthMethodId(initResult: AcpInitializeResult): string | null {
  if (!Array.isArray(initResult.authMethods)) return null;
  for (const method of initResult.authMethods) {
    if (method && typeof method.id === 'string' && method.id.trim()) {
      return method.id.trim();
    }
  }
  return null;
}

/**
 * Runs an ACP session operation and lazily falls back to `authenticate` once
 * when the agent rejects the call with an authentication-required error.
 */
export async function withAcpAuthFallback<T>(
  client: AcpClient,
  initResult: AcpInitializeResult,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const methodId = firstAcpAuthMethodId(initResult);
    if (!methodId || !isAcpAuthRequiredError(error)) {
      throw error;
    }
    await client.authenticate(methodId, signal);
    return await fn();
  }
}

interface ActivePrompt {
  readonly handlers: AcpPromptHandlers;
  readonly signal?: AbortSignal;
  cancelled: boolean;
  pendingPermissions: number;
  readonly activeTools: Map<string, string>;
  lastActivityAt: number;
  emittedWaiting: boolean;
  emittedSuspectedStuck: boolean;
  waiters: Array<() => void>;
  onActivity: () => void;
  nextActivity: () => Promise<void>;
}

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const LIVENESS_RECHECK_CAP_MS = 30_000;

function isTerminalToolStatus(status: string): boolean {
  const lower = status.trim().toLowerCase();
  return (
    lower === 'completed' ||
    lower === 'failed' ||
    lower === 'cancelled' ||
    lower === 'canceled' ||
    lower === 'error'
  );
}

function formatSilentDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m${sec}s` : `${sec}s`;
}

function formatLivenessMessage(info: Omit<HarnessLivenessInfo, 'message'>): string {
  const details: string[] = [`silent ${formatSilentDuration(info.silentMs)}`];
  if (info.childProcessCount !== undefined && info.childProcessCount > 0) {
    details.push(
      `${info.childProcessCount} child ${info.childProcessCount === 1 ? 'proc' : 'procs'}`,
    );
  }
  if (info.cpuActive) details.push('CPU active');
  if (info.stderrActive) details.push('stderr active');

  if (info.status === 'active') {
    return 'ACP agent resumed activity';
  }
  const waitingChild = info.blockedChildren?.find((c) => c.waitingForInput) ?? info.blockedChildren?.[0];
  if (info.waitingForInput && waitingChild) {
    const cmdClip =
      waitingChild.command.length > 64
        ? `${waitingChild.command.slice(0, 63)}…`
        : waitingChild.command;
    return `Waiting for interactive input: ${cmdClip} (PID ${waitingChild.pid} · ${details.join(' · ')})`;
  }
  if (info.status === 'suspected_stuck') {
    return `ACP agent suspected stuck (${details.join(' · ')})`;
  }
  if (info.status === 'waiting_tool' && info.activeTools && info.activeTools.length > 0) {
    const names = [...new Set(info.activeTools)].slice(0, 3).join(', ');
    return `Waiting on ${names} (${details.join(' · ')})`;
  }
  return `ACP agent process active (${details.join(' · ')})`;
}

/**
 * ACP JSON-RPC 2.0 client managing initialization, sessions, prompt streaming, permissions, and cancellation.
 */
export class AcpClient {
  private readonly conn: JsonRpcConn;
  private readonly active = new Map<string, ActivePrompt>();
  private readonly idleTimeoutMs: number;
  private readonly idleTimeoutAction: AcpIdleTimeoutAction;
  private readonly livenessRecheckCapMs: number;
  private readonly clientInfo: { name: string; title: string; version: string };

  constructor(
    private readonly endpoint: AcpEndpoint,
    options: Pick<
      AcpAgentSpawnConfig,
      'idleTimeoutMs' | 'idleTimeoutAction' | 'clientInfo' | 'maxLineBytes'
    > & { readonly livenessRecheckCapMs?: number } = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.idleTimeoutAction = options.idleTimeoutAction ?? 'abort';
    this.livenessRecheckCapMs =
      options.livenessRecheckCapMs && options.livenessRecheckCapMs > 0
        ? options.livenessRecheckCapMs
        : LIVENESS_RECHECK_CAP_MS;
    this.clientInfo = {
      name: options.clientInfo?.name ?? 'harnix',
      title: options.clientInfo?.title ?? 'Harnix ACP Client',
      version: options.clientInfo?.version ?? '0.1.0',
    };

    this.conn = new JsonRpcConn(endpoint, { maxLineBytes: options.maxLineBytes });
    this.conn.setNotificationHandler((method, params) => this.handleNotification(method, params));
    this.conn.setRequestHandler((method, params) => this.handleRequest(method, params));
  }

  isAlive(): boolean {
    return this.endpoint.isAlive ? this.endpoint.isAlive() : true;
  }

  async initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    let result: AcpInitializeResult;
    try {
      result = (await this.conn.call(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: this.clientInfo,
        },
        signal,
      )) as AcpInitializeResult;
    } catch (error) {
      const tail = this.endpoint.stderrTail();
      if (tail) {
        const baseMsg = error instanceof Error ? error.message : String(error);
        if (!baseMsg.includes(tail)) {
          const code = error instanceof HarnixError ? error.code : 'ACP_PROCESS_ERROR';
          throw new HarnixError(code, `${baseMsg}: ${tail}`, { cause: error });
        }
      }
      throw error;
    }

    if (result.protocolVersion !== 1) {
      throw new HarnixError(
        'ACP_PROTOCOL_ERROR',
        `Unsupported ACP protocolVersion: ${String(result.protocolVersion)}`,
      );
    }
    return result;
  }

  async authenticate(methodId: string, signal?: AbortSignal): Promise<void> {
    await this.conn.call('authenticate', { methodId }, signal);
  }

  async newSessionWithInfo(
    cwd: string,
    mcpServers: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<AcpSessionInitInfo> {
    const result = (await this.conn.call(
      'session/new',
      { cwd: path.resolve(cwd), mcpServers: [...mcpServers] },
      signal,
    )) as { sessionId?: string; configOptions?: unknown };

    if (!result.sessionId) {
      throw new HarnixError('ACP_PROTOCOL_ERROR', 'ACP session/new returned empty sessionId');
    }
    return {
      sessionId: result.sessionId,
      models: extractModelsFromSessionPayload(result),
      ...(Array.isArray(result.configOptions) ? { configOptions: result.configOptions } : {}),
    };
  }

  async newSession(
    cwd: string,
    mcpServers: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<string> {
    const info = await this.newSessionWithInfo(cwd, mcpServers, signal);
    return info.sessionId;
  }

  async loadSessionWithInfo(
    sessionId: string,
    cwd: string,
    mcpServers: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<{ readonly models: AcpSessionModelsState; readonly configOptions?: readonly unknown[] }> {
    const result = (await this.conn.call(
      'session/load',
      { sessionId, cwd: path.resolve(cwd), mcpServers: [...mcpServers] },
      signal,
    )) as { configOptions?: unknown } | undefined;
    return {
      models: extractModelsFromSessionPayload(result),
      ...(result && Array.isArray(result.configOptions) ? { configOptions: result.configOptions } : {}),
    };
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly unknown[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.loadSessionWithInfo(sessionId, cwd, mcpServers, signal);
  }

  async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
    await this.conn.call('session/set_mode', { sessionId, modeId }, signal);
  }

  async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    await this.conn.call('session/set_model', { sessionId, modelId }, signal);
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<{ readonly configOptions?: readonly unknown[]; readonly models: AcpSessionModelsState | null }> {
    const result = (await this.conn.call(
      'session/set_config_option',
      { sessionId, configId, value },
      signal,
    )) as { configOptions?: unknown } | undefined;
    const configOptions = result && Array.isArray(result.configOptions) ? result.configOptions : undefined;
    return {
      ...(configOptions ? { configOptions } : {}),
      models: configOptions ? extractModelsFromConfigOptions(configOptions) : null,
    };
  }

  async prompt(
    sessionId: string,
    text: string,
    handlers: AcpPromptHandlers = {},
    signal?: AbortSignal,
    attachments?: readonly HarnessAttachment[],
  ): Promise<string> {
    const promptStartedAt = Date.now();
    const active: ActivePrompt = {
      handlers,
      signal,
      cancelled: false,
      pendingPermissions: 0,
      activeTools: new Map<string, string>(),
      lastActivityAt: promptStartedAt,
      emittedWaiting: false,
      emittedSuspectedStuck: false,
      waiters: [],
      onActivity: () => {
        active.lastActivityAt = Date.now();
        const list = active.waiters.splice(0);
        for (const w of list) w();
      },
      nextActivity: () =>
        new Promise<void>((resolve) => {
          active.waiters.push(resolve);
        }),
    };
    this.active.set(sessionId, active);

    let onAbortListener: (() => void) | undefined;
    const abortPromise: Promise<{ kind: 'abort' }> | undefined = signal
      ? signal.aborted
        ? Promise.resolve({ kind: 'abort' as const })
        : new Promise<{ kind: 'abort' }>((resolve) => {
            onAbortListener = () => resolve({ kind: 'abort' as const });
            signal.addEventListener('abort', onAbortListener, { once: true });
          })
      : undefined;

    try {
      const promptBlocks: Array<Record<string, unknown>> = [];
      if (text.trim()) {
        promptBlocks.push({ type: 'text', text });
      }
      if (attachments && attachments.length > 0) {
        for (const att of attachments) {
          if (att.kind === 'image') {
            promptBlocks.push({
              type: 'image',
              mimeType: att.mimeType,
              data: att.dataBase64,
            });
          }
        }
      }
      if (promptBlocks.length === 0) {
        promptBlocks.push({ type: 'text', text });
      }

      const outcomePromise = this.conn
        .call('session/prompt', { sessionId, prompt: promptBlocks })
        .then(
          (res) => ({
            ok: true as const,
            stopReason: String((res as { stopReason?: string })?.stopReason ?? 'end_turn'),
          }),
          (error) => ({ ok: false as const, error }),
        );

      let prevSample = await this.endpoint.probeLiveness?.({ baseline: true }).catch(() => undefined);
      let lastSampleAt = Date.now();
      let consecutiveWaitingInputProbes = 0;
      const sampleRefreshIntervalMs = Math.min(Math.max(Math.floor(this.idleTimeoutMs / 2), 1_000), 10_000);

      while (true) {
        const earlyToolProbeEligible =
          !active.emittedWaiting &&
          active.activeTools.size > 0 &&
          this.idleTimeoutMs > this.livenessRecheckCapMs;
        const waitMs = active.emittedWaiting
          ? Math.min(this.idleTimeoutMs, this.livenessRecheckCapMs)
          : earlyToolProbeEligible
            ? this.livenessRecheckCapMs
            : this.idleTimeoutMs;
        const idle = active.pendingPermissions === 0 ? waitWithCancel(waitMs) : undefined;
        const racers: Array<
          Promise<
            | { kind: 'outcome'; outcome: Awaited<typeof outcomePromise> }
            | { kind: 'activity' }
            | { kind: 'idle' }
            | { kind: 'abort' }
          >
        > = [
          outcomePromise.then((outcome) => ({ kind: 'outcome' as const, outcome })),
          active.nextActivity().then(() => ({ kind: 'activity' as const })),
        ];
        if (idle) racers.push(idle.promise.then(() => ({ kind: 'idle' as const })));
        if (abortPromise) racers.push(abortPromise);

        let race: Awaited<(typeof racers)[number]>;
        try {
          race = await Promise.race(racers);
        } finally {
          idle?.cancel();
        }

        if (race.kind === 'activity') {
          consecutiveWaitingInputProbes = 0;
          if (active.emittedWaiting || active.emittedSuspectedStuck) {
            active.emittedWaiting = false;
            active.emittedSuspectedStuck = false;
            const resumedInfo: Omit<HarnessLivenessInfo, 'message'> = {
              status: 'active',
              silentMs: 0,
              elapsedMs: Math.max(0, Date.now() - promptStartedAt),
              processAlive: true,
              activeTools: [...active.activeTools.values()],
            };
            active.handlers.onLiveness?.({
              ...resumedInfo,
              message: formatLivenessMessage(resumedInfo),
            });
          }
          if (this.endpoint.probeLiveness && Date.now() - lastSampleAt >= sampleRefreshIntervalMs) {
            prevSample = await this.endpoint.probeLiveness({ baseline: true }).catch(() => prevSample);
            lastSampleAt = Date.now();
          }
          continue;
        }

        if (race.kind === 'outcome') {
          if (!race.outcome.ok) {
            const tail = this.endpoint.stderrTail();
            const baseMsg =
              race.outcome.error instanceof Error
                ? race.outcome.error.message
                : String(race.outcome.error);
            throw new HarnixError(
              'ACP_PROCESS_ERROR',
              tail ? `${baseMsg}: ${tail}` : baseMsg,
              { cause: race.outcome.error },
            );
          }
          return race.outcome.stopReason;
        }

        if (race.kind === 'abort') {
          active.cancelled = true;
          await this.cancel(sessionId).catch(() => {});
          if (signal?.reason instanceof HarnixError) {
            throw signal.reason;
          }
          throw new HarnixError('CANCELLED', 'ACP prompt cancelled by caller');
        }

        // race.kind === 'idle': verify peer liveness before cancelling.
        if (!this.isAlive()) {
          const tail = this.endpoint.stderrTail();
          throw new HarnixError(
            'ACP_PROCESS_ERROR',
            tail ? `ACP process exited unexpectedly: ${tail}` : 'ACP process exited unexpectedly',
          );
        }

        const currSample = await this.endpoint.probeLiveness?.().catch(() => undefined);
        const evalResult = evaluateProcessActivity(prevSample, currSample);
        prevSample = currSample;
        lastSampleAt = Date.now();

        if (!evalResult.alive) {
          const tail = this.endpoint.stderrTail();
          throw new HarnixError(
            'ACP_PROCESS_ERROR',
            tail ? `ACP process exited unexpectedly: ${tail}` : 'ACP process exited unexpectedly',
          );
        }

        consecutiveWaitingInputProbes = evalResult.waitingForInput
          ? consecutiveWaitingInputProbes + 1
          : 0;

        const activeTools = [...active.activeTools.values()];
        const now = Date.now();
        const silentMs = Math.max(0, now - active.lastActivityAt);
        const elapsedMs = Math.max(0, now - promptStartedAt);
        const rawStderr = this.endpoint.stderrTail().trim();
        const stderrTail = rawStderr ? rawStderr.slice(-400) : undefined;

        // During early silent probes (before full idleTimeoutMs), stay quiet unless OS probe
        // confirmed an interactive TTY read block across two consecutive silent intervals.
        if (earlyToolProbeEligible && silentMs < this.idleTimeoutMs && consecutiveWaitingInputProbes < 2) {
          continue;
        }

        const extraTelemetry: Partial<Omit<HarnessLivenessInfo, 'message'>> = {
          ...(evalResult.childProcessCount !== undefined
            ? { childProcessCount: evalResult.childProcessCount }
            : {}),
          cpuActive: evalResult.cpuActive,
          ...(evalResult.childCpuActive !== undefined
            ? { childCpuActive: evalResult.childCpuActive }
            : {}),
          stderrActive: evalResult.stderrActive,
          ...(stderrTail ? { stderrTail } : {}),
          ...(evalResult.waitingForInput ? { waitingForInput: true } : {}),
          ...(evalResult.blockedChildren && evalResult.blockedChildren.length > 0
            ? { blockedChildren: evalResult.blockedChildren }
            : {}),
        };

        if (activeTools.length > 0) {
          active.emittedWaiting = true;
          const baseInfo: Omit<HarnessLivenessInfo, 'message'> = {
            status: 'waiting_tool',
            silentMs,
            elapsedMs,
            processAlive: true,
            activeTools,
            ...extraTelemetry,
          };
          active.handlers.onLiveness?.({ ...baseInfo, message: formatLivenessMessage(baseInfo) });
          continue;
        }

        if (evalResult.hasActivity) {
          active.emittedWaiting = true;
          const baseInfo: Omit<HarnessLivenessInfo, 'message'> = {
            status: 'process_active',
            silentMs,
            elapsedMs,
            processAlive: true,
            ...extraTelemetry,
          };
          active.handlers.onLiveness?.({ ...baseInfo, message: formatLivenessMessage(baseInfo) });
          continue;
        }

        // If the peer was previously confirmed active (e.g. a child process just exited),
        // grant one full idleTimeoutMs grace window for it to process results and respond
        // before declaring suspected stuck or idle timeout — except when OS probe explicitly
        // confirmed a child is blocked waiting for interactive PTY input.
        if (active.emittedWaiting && !active.emittedSuspectedStuck && !evalResult.waitingForInput) {
          active.emittedWaiting = false;
          active.lastActivityAt = Date.now();
          continue;
        }

        if (this.idleTimeoutAction === 'warn') {
          active.emittedWaiting = true;
          active.emittedSuspectedStuck = true;
          const baseInfo: Omit<HarnessLivenessInfo, 'message'> = {
            status: 'suspected_stuck',
            silentMs,
            elapsedMs,
            processAlive: true,
            activeTools,
            ...extraTelemetry,
          };
          active.handlers.onLiveness?.({ ...baseInfo, message: formatLivenessMessage(baseInfo) });
          continue;
        }

        active.cancelled = true;
        await this.cancel(sessionId).catch(() => {});
        throw new HarnixError(
          'TIMEOUT',
          `ACP prompt idle timeout after ${this.idleTimeoutMs}ms (no active tools or process activity)`,
          { retryable: true },
        );
      }
    } finally {
      if (signal && onAbortListener) {
        signal.removeEventListener('abort', onAbortListener);
      }
      if (this.active.get(sessionId) === active) {
        this.active.delete(sessionId);
      }
    }
  }

  async cancel(sessionId: string): Promise<void> {
    await this.conn.notify('session/cancel', { sessionId });
  }

  async close(): Promise<void> {
    await this.endpoint.close();
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    const sessionId = typeof obj['sessionId'] === 'string' ? obj['sessionId'] : '';
    const active = this.active.get(sessionId);
    if (!active || active.cancelled) return;

    const decoded = decodeSessionUpdate(params);
    if (decoded.kind === 'tool_call') {
      const key = decoded.toolCallId || decoded.toolName || 'tool';
      if (isTerminalToolStatus(decoded.toolStatus)) {
        active.activeTools.delete(key);
      } else {
        active.activeTools.set(key, decoded.toolName || 'tool');
      }
    } else if (decoded.kind === 'tool_call_update') {
      const key = decoded.toolCallId || decoded.toolName || 'tool';
      if (isTerminalToolStatus(decoded.toolStatus)) {
        active.activeTools.delete(key);
      } else if (key && !active.activeTools.has(key)) {
        active.activeTools.set(key, decoded.toolName || 'tool');
      }
    }

    if (active.emittedWaiting) {
      active.emittedWaiting = false;
      active.handlers.onLiveness?.({
        status: 'active',
        silentMs: 0,
        processAlive: true,
      });
    }

    active.onActivity();
    if (decoded.kind !== 'ignored') {
      active.handlers.onEvent?.(decoded);
    }
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'session/request_permission') {
      throw new HarnixError('ACP_PROTOCOL_ERROR', `Unsupported ACP server request: ${method}`);
    }

    const { sessionId, request } = decodePermissionRequest(params);
    const active = this.active.get(sessionId);

    if (!active || active.cancelled) {
      return { outcome: { outcome: 'cancelled' } };
    }

    active.pendingPermissions += 1;
    active.onActivity();
    try {
      const handler = active.handlers.onPermission ?? allowAllPermissions;
      const decision = await handler(request, active.signal ?? new AbortController().signal);
      return toAcpPermissionResponse(decision, request);
    } finally {
      active.pendingPermissions = Math.max(0, active.pendingPermissions - 1);
      active.onActivity();
    }
  }
}

function toAcpPermissionResponse(
  decision: PermissionDecision,
  request: PermissionRequest,
): Record<string, unknown> {
  if (decision.outcome === 'cancel') {
    return { outcome: { outcome: 'cancelled' } };
  }

  if (decision.optionId) {
    return { outcome: { outcome: 'selected', optionId: decision.optionId } };
  }

  const options = request.options ?? [];
  const matched =
    decision.outcome === 'allow'
      ? options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
      : options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');

  if (matched) {
    return { outcome: { outcome: 'selected', optionId: matched.optionId } };
  }

  if (decision.outcome === 'allow') {
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
  }
  return { outcome: { outcome: 'cancelled' } };
}
