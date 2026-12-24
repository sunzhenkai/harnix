import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PROMPT_TIMEOUT_MS,
  type AcpAgentEntry,
} from '@harnix/core';
import { lookPath } from './client.js';

const execFileAsync = promisify(execFile);

const COMMON_BIN_DIRS = [
  '~/.local/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '~/.npm-global/bin',
  '~/.cargo/bin',
  '~/.asdf/shims',
  '~/.local/share/mise/shims',
  '~/.kimi-code/bin',
  '~/.qoder/entry',
  '~/.qoder-cn/entry',
];

const DEFAULT_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

let cachedLoginShellPath: string | null = null;

function expandHome(input: string, homeDir: string): string {
  if (input === '~') return homeDir;
  if (input.startsWith('~/') || input.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

function mergePathEntries(segments: readonly string[], homeDir: string): string {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const segment of segments) {
    for (const part of segment.split(path.delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const expanded = expandHome(trimmed, homeDir);
      if (!seen.has(expanded)) {
        seen.add(expanded);
        result.push(expanded);
      }
    }
  }
  return result.join(path.delimiter);
}

export interface ResolveLoginShellPathOptions {
  readonly forceRefresh?: boolean;
  readonly timeoutMs?: number;
  readonly shell?: string;
  readonly basePath?: string;
  readonly homeDir?: string;
}

/**
 * Resolves the user's login-shell PATH on macOS/Linux (merging common tool bin directories)
 * so GUI/Electron processes can locate CLI tools and ACP adapters.
 */
export async function resolveLoginShellPath(
  options: ResolveLoginShellPathOptions = {},
): Promise<string> {
  const homeDir = options.homeDir ?? os.homedir();
  const basePath = options.basePath ?? process.env['PATH'] ?? '';
  const commonDirs = COMMON_BIN_DIRS.map((dir) => expandHome(dir, homeDir));

  if (process.platform === 'win32') {
    return mergePathEntries([basePath, ...commonDirs], homeDir);
  }

  const useCache =
    !options.forceRefresh &&
    options.shell === undefined &&
    options.basePath === undefined &&
    options.homeDir === undefined;

  if (useCache && cachedLoginShellPath !== null) {
    return cachedLoginShellPath;
  }

  const shell = options.shell ?? process.env['SHELL'] ?? '/bin/sh';
  const timeoutMs = options.timeoutMs ?? 3_000;
  let shellPath = '';

  try {
    const { stdout } = await execFileAsync(shell, ['-lc', 'printf "%s" "$PATH"'], {
      timeout: timeoutMs,
      env: { ...process.env, HOME: homeDir },
    });
    shellPath = stdout.trim();
  } catch {
    // Fall back to basePath + commonDirs if login shell invocation fails or times out.
  }

  const merged = mergePathEntries([shellPath, basePath, ...commonDirs], homeDir);
  if (useCache) {
    cachedLoginShellPath = merged;
  }
  return merged;
}

export interface LocalAgentPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly acpCommand: string;
  readonly acpArgs: readonly string[];
  readonly cliCommand: string;
  readonly configDirs: readonly string[];
  readonly defaultEnvPassthrough: readonly string[];
  readonly installHint: string;
  readonly installCommand?: {
    readonly command: string;
    readonly args: readonly string[];
  };
  readonly fallbackCommand?: {
    readonly command: string;
    readonly args: readonly string[];
  };
}

export const LOCAL_AGENT_PRESETS: readonly LocalAgentPreset[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic Claude Code CLI via Zed ACP adapter',
    acpCommand: 'claude-agent-acp',
    acpArgs: [],
    cliCommand: 'claude',
    configDirs: ['~/.claude'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'ANTHROPIC_API_KEY'],
    installHint: 'npm install -g @zed-industries/claude-agent-acp',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@zed-industries/claude-agent-acp'],
    },
    fallbackCommand: {
      command: 'npx',
      args: ['-y', '@zed-industries/claude-agent-acp'],
    },
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    description: 'OpenAI Codex CLI via Zed ACP adapter',
    acpCommand: 'codex-acp',
    acpArgs: [],
    cliCommand: 'codex',
    configDirs: ['~/.codex'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'OPENAI_API_KEY'],
    installHint: 'npm install -g @zed-industries/codex-acp',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@zed-industries/codex-acp'],
    },
    fallbackCommand: {
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
    },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    description: 'OpenCode CLI with native ACP mode',
    acpCommand: 'opencode',
    acpArgs: ['acp'],
    cliCommand: 'opencode',
    configDirs: ['~/.config/opencode', '~/.opencode'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    installHint: 'npm install -g opencode-ai',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', 'opencode-ai'],
    },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI with experimental ACP mode',
    acpCommand: 'gemini',
    acpArgs: ['--experimental-acp'],
    cliCommand: 'gemini',
    configDirs: ['~/.gemini'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    installHint: 'npm install -g @google/gemini-cli',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@google/gemini-cli'],
    },
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    description: 'DeepSeek Harness CLI (dsh) with ACP profile',
    acpCommand: 'dsh',
    acpArgs: ['--profile', 'acp'],
    cliCommand: 'dsh',
    configDirs: ['~/.dsh'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'DEEPSEEK_API_KEY', 'DSH_HOME'],
    installHint: 'npm install -g @deepseek-ai/dsh',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@deepseek-ai/dsh'],
    },
    fallbackCommand: {
      command: 'npx',
      args: ['-y', '@deepseek-ai/dsh', '--profile', 'acp'],
    },
  },
  {
    id: 'goose',
    name: 'Goose',
    description: 'Block Goose agent with native ACP support',
    acpCommand: 'goose',
    acpArgs: ['acp'],
    cliCommand: 'goose',
    configDirs: ['~/.config/goose'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    installHint: 'brew install block/tap/goose',
    installCommand: {
      command: 'brew',
      args: ['install', 'block/tap/goose'],
    },
  },
  {
    id: 'cursor-agent',
    name: 'Cursor Agent',
    description: 'Cursor Agent CLI with native ACP mode',
    acpCommand: 'cursor-agent',
    acpArgs: ['acp'],
    cliCommand: 'cursor-agent',
    configDirs: ['~/.cursor'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'],
    installHint: 'curl https://cursor.com/install -fsS | bash',
  },
  {
    id: 'kimi',
    name: 'Kimi Code',
    description: 'Moonshot AI Kimi Code CLI with native ACP mode',
    acpCommand: 'kimi',
    acpArgs: ['acp'],
    cliCommand: 'kimi',
    configDirs: ['~/.kimi-code', '~/.kimi'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'KIMI_CODE_HOME', 'KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    installHint: 'npm install -g @moonshot-ai/kimi-code',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@moonshot-ai/kimi-code'],
    },
  },
  {
    id: 'qodercli',
    name: 'Qoder CLI',
    description: 'Qoder CLI with native ACP mode',
    acpCommand: 'qodercli',
    acpArgs: ['--acp'],
    cliCommand: 'qodercli',
    configDirs: ['~/.qoder'],
    defaultEnvPassthrough: ['PATH', 'HOME', 'LANG', 'QODER_PERSONAL_ACCESS_TOKEN', 'QODER_CONFIG_DIR'],
    installHint: 'npm install -g @qoder-ai/qodercli',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@qoder-ai/qodercli'],
    },
  },
  {
    id: 'qoderclicn',
    name: 'Qoder CLI (CN)',
    description: 'Qoder CLI China edition with native ACP mode',
    acpCommand: 'qoderclicn',
    acpArgs: ['--acp'],
    cliCommand: 'qoderclicn',
    configDirs: ['~/.qoder-cn'],
    defaultEnvPassthrough: [
      'PATH',
      'HOME',
      'LANG',
      'QODER_PERSONAL_ACCESS_TOKEN',
      'QODER_CONFIG_DIR',
      'QODERCN_CLI_HOME',
    ],
    installHint: 'npm install -g @qodercn-ai/qoderclicn',
    installCommand: {
      command: 'npm',
      args: ['install', '-g', '@qodercn-ai/qoderclicn'],
    },
  },
];

export type DiscoveredAgentStatus = 'ready' | 'cli_only' | 'not_found';

export interface DiscoveredLocalAgent {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: DiscoveredAgentStatus;
  readonly acpCommand: string;
  readonly acpArgs: readonly string[];
  readonly resolvedCommand: string | null;
  readonly resolvedCliPath: string | null;
  readonly configDirFound: boolean;
  readonly suggestedEntry: AcpAgentEntry;
  readonly installHint: string;
  readonly canAutoInstall: boolean;
}

export interface DiscoverLocalAgentsOptions {
  readonly pathEnv?: string;
  readonly presets?: readonly LocalAgentPreset[];
  readonly homeDir?: string;
  readonly lookPathFn?: (command: string, pathEnv?: string) => Promise<string | null>;
  readonly existsFn?: (targetPath: string) => Promise<boolean>;
}

async function defaultExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers locally installed ACP agents and underlying CLIs against built-in presets.
 */
export async function discoverLocalAgents(
  options: DiscoverLocalAgentsOptions = {},
): Promise<readonly DiscoveredLocalAgent[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const pathEnv = options.pathEnv ?? (await resolveLoginShellPath({ homeDir }));
  const presets = options.presets ?? LOCAL_AGENT_PRESETS;
  const lookup = options.lookPathFn ?? lookPath;
  const exists = options.existsFn ?? defaultExists;

  const results: DiscoveredLocalAgent[] = [];
  for (const preset of presets) {
    const sameBinary = preset.cliCommand === preset.acpCommand;
    const resolvedCommand = await lookup(preset.acpCommand, pathEnv);
    const resolvedCliPath = sameBinary
      ? resolvedCommand
      : await lookup(preset.cliCommand, pathEnv);

    let configDirFound = false;
    for (const dir of preset.configDirs) {
      if (await exists(expandHome(dir, homeDir))) {
        configDirFound = true;
        break;
      }
    }

    const status: DiscoveredAgentStatus = resolvedCommand
      ? 'ready'
      : !sameBinary && (resolvedCliPath || configDirFound)
        ? 'cli_only'
        : 'not_found';

    const suggestedEnabled = Boolean(resolvedCommand || preset.fallbackCommand);
    const suggestedCommand = resolvedCommand ?? preset.fallbackCommand?.command ?? preset.acpCommand;
    const suggestedArgs = resolvedCommand
      ? [...preset.acpArgs]
      : preset.fallbackCommand
        ? [...preset.fallbackCommand.args]
        : [...preset.acpArgs];

    results.push({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      status,
      acpCommand: preset.acpCommand,
      acpArgs: [...preset.acpArgs],
      resolvedCommand,
      resolvedCliPath,
      configDirFound,
      installHint: preset.installHint,
      canAutoInstall: Boolean(preset.installCommand),
      suggestedEntry: {
        id: preset.id,
        name: preset.name,
        enabled: suggestedEnabled,
        command: suggestedCommand,
        args: suggestedArgs,
        envPassthrough: [...preset.defaultEnvPassthrough],
        cwdPolicy: 'workspace',
        initTimeoutMs: 30_000,
        promptTimeoutMs: DEFAULT_ACP_PROMPT_TIMEOUT_MS,
        idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
        permission: {
          mode: 'ask',
          allowRead: true,
          allowSearch: true,
          allowFetch: false,
          allowWrite: false,
          allowExecute: false,
        },
      },
    });
  }

  return results;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface InstallLocalAgentOptions {
  readonly presets?: readonly LocalAgentPreset[];
  readonly homeDir?: string;
  readonly pathEnv?: string;
  readonly timeoutMs?: number;
  readonly lookPathFn?: (command: string, pathEnv?: string) => Promise<string | null>;
  readonly resolvePathFn?: (options: ResolveLoginShellPathOptions) => Promise<string>;
  readonly execFileFn?: ExecFileFn;
  readonly accessFn?: (targetPath: string, mode?: number) => Promise<void>;
}

export interface InstallLocalAgentResult {
  readonly ok: boolean;
  readonly presetId: string;
  readonly alreadyInstalled?: boolean;
  readonly resolvedCommand?: string | null;
  readonly message: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly installHint?: string;
}

async function defaultExecFileFn(
  file: string,
  args: readonly string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], {
    timeout: options.timeout,
    env: options.env,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
  };
}

/**
 * Installs a preset ACP adapter using its configured package manager command (without shell=true)
 * and resolves the installed executable path.
 */
export async function installLocalAgentAdapter(
  presetId: string,
  options: InstallLocalAgentOptions = {},
): Promise<InstallLocalAgentResult> {
  const presets = options.presets ?? LOCAL_AGENT_PRESETS;
  const preset = presets.find((p) => p.id === presetId);
  if (!preset) {
    return {
      ok: false,
      presetId,
      message: `未找到内置 Agent 预设: ${presetId}`,
    };
  }
  if (!preset.installCommand) {
    return {
      ok: false,
      presetId,
      message: `${preset.name} 暂不支持自动安装，请手动执行：${preset.installHint}`,
      installHint: preset.installHint,
    };
  }

  const homeDir = options.homeDir ?? os.homedir();
  const resolvePath = options.resolvePathFn ?? resolveLoginShellPath;
  const lookup = options.lookPathFn ?? lookPath;
  const execFn = options.execFileFn ?? defaultExecFileFn;
  const accessFn = options.accessFn ?? access;
  const timeoutMs = options.timeoutMs ?? 120_000;

  const initialPath = options.pathEnv ?? (await resolvePath({ forceRefresh: true, homeDir }));
  const existing = await lookup(preset.acpCommand, initialPath);
  if (existing) {
    return {
      ok: true,
      presetId,
      alreadyInstalled: true,
      resolvedCommand: existing,
      message: `${preset.name} ACP 适配器已安装`,
    };
  }

  const installerPath = await lookup(preset.installCommand.command, initialPath);
  if (!installerPath) {
    return {
      ok: false,
      presetId,
      message: `未在 PATH 中找到 ${preset.installCommand.command}，请先安装或手动执行：${preset.installHint}`,
      installHint: preset.installHint,
    };
  }

  const execEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    PATH: initialPath,
  };

  let installStdout = '';
  let installStderr = '';
  try {
    const out = await execFn(installerPath, preset.installCommand.args, {
      timeout: timeoutMs,
      env: execEnv,
    });
    installStdout = out.stdout;
    installStderr = out.stderr;
  } catch (error) {
    const err = error as { message?: string; stdout?: string; stderr?: string };
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    return {
      ok: false,
      presetId,
      message: `自动安装 ${preset.name} 失败：${err.message ?? String(error)}`,
      ...(stdout ? { stdout } : {}),
      ...(stderr ? { stderr } : {}),
      installHint: preset.installHint,
    };
  }

  if (preset.installCommand.command === 'npm') {
    const misePath = await lookup('mise', initialPath);
    if (misePath) {
      await execFn(misePath, ['reshim'], { timeout: 10_000, env: execEnv }).catch(() => {});
    }
  }

  const freshPath = options.pathEnv ?? (await resolvePath({ forceRefresh: true, homeDir }));
  let resolvedCommand = await lookup(preset.acpCommand, freshPath);

  if (!resolvedCommand && preset.installCommand.command === 'npm') {
    try {
      const prefixOut = await execFn(installerPath, ['prefix', '-g'], {
        timeout: 10_000,
        env: execEnv,
      });
      const prefix = prefixOut.stdout.trim();
      if (prefix) {
        const candidates =
          process.platform === 'win32'
            ? [path.join(prefix, `${preset.acpCommand}.cmd`), path.join(prefix, preset.acpCommand)]
            : [path.join(prefix, 'bin', preset.acpCommand)];
        for (const candidate of candidates) {
          try {
            await accessFn(candidate, constants.X_OK);
            resolvedCommand = candidate;
            break;
          } catch {
            // keep trying
          }
        }
      }
    } catch {
      // ignore npm prefix lookup error
    }
  }

  if (resolvedCommand) {
    return {
      ok: true,
      presetId,
      alreadyInstalled: false,
      resolvedCommand,
      ...(installStdout ? { stdout: installStdout } : {}),
      ...(installStderr ? { stderr: installStderr } : {}),
      message: `已安装 ${preset.name} ACP 适配器`,
    };
  }

  return {
    ok: false,
    presetId,
    resolvedCommand: null,
    ...(installStdout ? { stdout: installStdout } : {}),
    ...(installStderr ? { stderr: installStderr } : {}),
    message: `安装命令已执行，但在 PATH 中仍未找到 ${preset.acpCommand}，请检查 PATH 后重试`,
    installHint: preset.installHint,
  };
}

export interface AcpRegistryEntry {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly repository?: string;
  readonly homepage?: string;
  readonly installHint?: string;
}

export interface AcpRegistryResult {
  readonly source: 'remote' | 'fallback';
  readonly entries: readonly AcpRegistryEntry[];
  readonly error?: string;
}

export interface FetchAcpRegistryOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

function presetsToRegistryEntries(presets: readonly LocalAgentPreset[]): AcpRegistryEntry[] {
  return presets.map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    command: preset.acpCommand,
    args: [...preset.acpArgs],
    installHint: preset.installHint,
  }));
}

function parseRegistryPayload(payload: unknown): AcpRegistryEntry[] | null {
  const rawList = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>)['agents'])
      ? ((payload as Record<string, unknown>)['agents'] as unknown[])
      : null;

  if (!rawList) return null;

  const entries: AcpRegistryEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj['id'] === 'string' ? obj['id'].trim() : '';
    const name = typeof obj['name'] === 'string' ? obj['name'].trim() : '';
    if (!id || !name) continue;

    const version = typeof obj['version'] === 'string' ? obj['version'] : undefined;
    const description = typeof obj['description'] === 'string' ? obj['description'] : undefined;
    const command = typeof obj['command'] === 'string' ? obj['command'] : undefined;
    const args = Array.isArray(obj['args'])
      ? obj['args'].filter((a): a is string => typeof a === 'string')
      : undefined;
    const repository = typeof obj['repository'] === 'string' ? obj['repository'] : undefined;
    const homepage = typeof obj['homepage'] === 'string' ? obj['homepage'] : undefined;
    const installHint = typeof obj['installHint'] === 'string' ? obj['installHint'] : undefined;

    entries.push({
      id,
      name,
      ...(version ? { version } : {}),
      ...(description ? { description } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(repository ? { repository } : {}),
      ...(homepage ? { homepage } : {}),
      ...(installHint ? { installHint } : {}),
    });
  }

  return entries.length > 0 ? entries : null;
}

/**
 * Fetches the official ACP Registry JSON with graceful fallback to built-in presets when offline or invalid.
 */
export async function fetchAcpRegistry(
  options: FetchAcpRegistryOptions = {},
): Promise<AcpRegistryResult> {
  const url = options.url ?? DEFAULT_REGISTRY_URL;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const fetchImpl = options.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    const data: unknown = await response.json();
    const parsed = parseRegistryPayload(data);
    if (!parsed) {
      throw new Error('Invalid ACP registry payload');
    }
    return { source: 'remote', entries: parsed };
  } catch (error) {
    return {
      source: 'fallback',
      entries: presetsToRegistryEntries(LOCAL_AGENT_PRESETS),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
