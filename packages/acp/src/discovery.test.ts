import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AcpAgentEntry } from '@harnix/core';
import {
  createAcpAgentPool,
  discoverLocalAgents,
  fetchAcpRegistry,
  installLocalAgentAdapter,
  LOCAL_AGENT_PRESETS,
  resolveLoginShellPath,
  type AcpEndpoint,
} from './index.js';

function createFakeEndpoint(): AcpEndpoint {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let alive = true;

  stdin.on('data', (chunk) => {
    const lines = chunk
      .toString('utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentInfo: { name: 'pool-agent', version: '1.0' } },
          })}\n`,
        );
      } else if (msg.method === 'session/new') {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'remote_pool_1' },
          })}\n`,
        );
      } else if (msg.method === 'session/prompt') {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'remote_pool_1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong' } },
            },
          })}\n`,
        );
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
      }
    }
  });

  return {
    stdin,
    stdout,
    stderrTail: () => '',
    isAlive: () => alive,
    close: async () => {
      alive = false;
      stdin.end();
      stdout.end();
    },
  };
}

describe('@harnix/acp discovery & pool', () => {
  it('merges common bin dirs in resolveLoginShellPath', async () => {
    const resolved = await resolveLoginShellPath({
      shell: '/bin/sh',
      basePath: '/usr/bin',
      homeDir: '/home/tester',
    });
    expect(resolved).toContain('/usr/bin');
    expect(resolved).toContain('/home/tester/.local/bin');
    expect(resolved).toContain('/home/tester/.asdf/shims');
    expect(resolved).toContain('/home/tester/.kimi-code/bin');
    expect(resolved).toContain('/home/tester/.qoder/entry');
    expect(resolved).toContain('/home/tester/.qoder-cn/entry');
  });

  it('discovers local agents with ready, cli_only, and not_found statuses', async () => {
    const discovered = await discoverLocalAgents({
      homeDir: '/home/tester',
      pathEnv: '/usr/local/bin',
      lookPathFn: async (cmd) => {
        if (cmd === 'claude-agent-acp') return '/usr/local/bin/claude-agent-acp';
        if (cmd === 'codex') return '/usr/local/bin/codex';
        return null;
      },
      existsFn: async (target) => target === '/home/tester/.gemini',
    });

    const claude = discovered.find((d) => d.id === 'claude-code');
    const codex = discovered.find((d) => d.id === 'codex');
    const gemini = discovered.find((d) => d.id === 'gemini-cli');
    const goose = discovered.find((d) => d.id === 'goose');

    expect(claude?.status).toBe('ready');
    expect(claude?.resolvedCommand).toBe('/usr/local/bin/claude-agent-acp');
    expect(claude?.suggestedEntry.enabled).toBe(true);
    expect(claude?.suggestedEntry.permission.mode).toBe('ask');
    expect(claude?.canAutoInstall).toBe(true);

    expect(codex?.status).toBe('cli_only');
    expect(codex?.resolvedCommand).toBeNull();
    expect(codex?.resolvedCliPath).toBe('/usr/local/bin/codex');
    expect(codex?.installHint).toContain('npm install -g @zed-industries/codex-acp');
    expect(codex?.suggestedEntry.enabled).toBe(true);
    expect(codex?.suggestedEntry.command).toBe('npx');
    expect(codex?.suggestedEntry.args).toEqual(['-y', '@zed-industries/codex-acp']);
    expect(codex?.canAutoInstall).toBe(true);

    // gemini-cli shares cliCommand and acpCommand: ~/.gemini alone must not report cli_only
    expect(gemini?.status).toBe('not_found');
    expect(gemini?.configDirFound).toBe(true);

    expect(goose?.status).toBe('not_found');
    expect(goose?.installHint).toBeTruthy();
  });

  it('discovers and installs deepseek-harness via @deepseek-ai/dsh and dsh --profile acp', async () => {
    const discovered = await discoverLocalAgents({
      homeDir: '/home/tester',
      pathEnv: '/usr/local/bin',
      lookPathFn: async () => null,
      existsFn: async (target) => target === '/home/tester/.dsh',
    });

    const dsh = discovered.find((d) => d.id === 'deepseek-harness');
    expect(dsh?.acpCommand).toBe('dsh');
    expect(dsh?.acpArgs).toEqual(['--profile', 'acp']);
    expect(dsh?.installHint).toBe('npm install -g @deepseek-ai/dsh');
    expect(dsh?.configDirFound).toBe(true);
    expect(dsh?.status).toBe('not_found');
    expect(dsh?.suggestedEntry.enabled).toBe(true);
    expect(dsh?.suggestedEntry.command).toBe('npx');
    expect(dsh?.suggestedEntry.args).toEqual(['-y', '@deepseek-ai/dsh', '--profile', 'acp']);
  });

  it('discovers and handles cursor-agent, kimi, qodercli, and qoderclicn presets', async () => {
    const discovered = await discoverLocalAgents({
      homeDir: '/home/tester',
      pathEnv: '/home/tester/.local/bin:/home/tester/.kimi-code/bin:/home/tester/.qoder/entry',
      lookPathFn: async (cmd) => {
        if (cmd === 'cursor-agent') return '/home/tester/.local/bin/cursor-agent';
        if (cmd === 'kimi') return '/home/tester/.kimi-code/bin/kimi';
        return null;
      },
      existsFn: async (target) =>
        target === '/home/tester/.cursor' ||
        target === '/home/tester/.kimi-code' ||
        target === '/home/tester/.qoder-cn',
    });

    const cursor = discovered.find((d) => d.id === 'cursor-agent');
    expect(cursor?.status).toBe('ready');
    expect(cursor?.acpCommand).toBe('cursor-agent');
    expect(cursor?.acpArgs).toEqual(['acp']);
    expect(cursor?.resolvedCommand).toBe('/home/tester/.local/bin/cursor-agent');
    expect(cursor?.configDirFound).toBe(true);
    expect(cursor?.canAutoInstall).toBe(false);
    expect(cursor?.installHint).toBe('curl https://cursor.com/install -fsS | bash');
    expect(cursor?.suggestedEntry.envPassthrough).toContain('CURSOR_API_KEY');
    expect(cursor?.suggestedEntry.envPassthrough).toContain('CURSOR_AUTH_TOKEN');

    const kimi = discovered.find((d) => d.id === 'kimi');
    expect(kimi?.status).toBe('ready');
    expect(kimi?.acpCommand).toBe('kimi');
    expect(kimi?.acpArgs).toEqual(['acp']);
    expect(kimi?.resolvedCommand).toBe('/home/tester/.kimi-code/bin/kimi');
    expect(kimi?.configDirFound).toBe(true);
    expect(kimi?.canAutoInstall).toBe(true);
    expect(kimi?.installHint).toBe('npm install -g @moonshot-ai/kimi-code');
    expect(kimi?.suggestedEntry.envPassthrough).toContain('KIMI_CODE_HOME');

    const qoder = discovered.find((d) => d.id === 'qodercli');
    expect(qoder?.status).toBe('not_found');
    expect(qoder?.acpCommand).toBe('qodercli');
    expect(qoder?.acpArgs).toEqual(['--acp']);
    expect(qoder?.configDirFound).toBe(false);
    expect(qoder?.canAutoInstall).toBe(true);
    expect(qoder?.installHint).toBe('npm install -g @qoder-ai/qodercli');
    expect(qoder?.suggestedEntry.envPassthrough).toContain('QODER_PERSONAL_ACCESS_TOKEN');

    const qodercn = discovered.find((d) => d.id === 'qoderclicn');
    expect(qodercn?.status).toBe('not_found');
    expect(qodercn?.acpCommand).toBe('qoderclicn');
    expect(qodercn?.acpArgs).toEqual(['--acp']);
    expect(qodercn?.configDirFound).toBe(true);
    expect(qodercn?.canAutoInstall).toBe(true);
    expect(qodercn?.installHint).toBe('npm install -g @qodercn-ai/qoderclicn');
    expect(qodercn?.suggestedEntry.envPassthrough).toContain('QODERCN_CLI_HOME');

    const cursorInstall = await installLocalAgentAdapter('cursor-agent');
    expect(cursorInstall.ok).toBe(false);
    expect(cursorInstall.message).toContain('暂不支持自动安装');

    let qoderInstalled = false;
    const qoderCalls: Array<{ file: string; args: readonly string[] }> = [];
    const qoderRes = await installLocalAgentAdapter('qoderclicn', {
      homeDir: '/home/tester',
      resolvePathFn: async () => '/usr/local/bin:/home/tester/.qoder-cn/entry',
      lookPathFn: async (cmd) => {
        if (cmd === 'qoderclicn') return qoderInstalled ? '/home/tester/.qoder-cn/entry/qoderclicn' : null;
        if (cmd === 'npm') return '/usr/local/bin/npm';
        return null;
      },
      execFileFn: async (file, args) => {
        qoderCalls.push({ file, args });
        if (file === '/usr/local/bin/npm' && args[0] === 'install') {
          qoderInstalled = true;
        }
        return { stdout: '', stderr: '' };
      },
    });
    expect(qoderRes.ok).toBe(true);
    expect(qoderRes.resolvedCommand).toBe('/home/tester/.qoder-cn/entry/qoderclicn');
    expect(qoderCalls).toEqual([
      { file: '/usr/local/bin/npm', args: ['install', '-g', '@qodercn-ai/qoderclicn'] },
    ]);

    let installed = false;
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const installRes = await installLocalAgentAdapter('deepseek-harness', {
      homeDir: '/home/tester',
      resolvePathFn: async () => '/usr/local/bin:/home/tester/.local/share/mise/shims',
      lookPathFn: async (cmd) => {
        if (cmd === 'dsh') return installed ? '/home/tester/.local/share/mise/shims/dsh' : null;
        if (cmd === 'npm') return '/usr/local/bin/npm';
        if (cmd === 'mise') return '/usr/local/bin/mise';
        return null;
      },
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        if (file === '/usr/local/bin/npm' && args[0] === 'install') {
          installed = true;
        }
        return { stdout: '', stderr: '' };
      },
    });
    expect(installRes.ok).toBe(true);
    expect(installRes.resolvedCommand).toBe('/home/tester/.local/share/mise/shims/dsh');
    expect(calls).toEqual([
      { file: '/usr/local/bin/npm', args: ['install', '-g', '@deepseek-ai/dsh'] },
      { file: '/usr/local/bin/mise', args: ['reshim'] },
    ]);
  });

  it('installs ACP adapter via installLocalAgentAdapter (already installed, npm + mise reshim, prefix fallback, errors)', async () => {
    // 1. Already installed
    const already = await installLocalAgentAdapter('claude-code', {
      pathEnv: '/usr/local/bin',
      lookPathFn: async (cmd) => (cmd === 'claude-agent-acp' ? '/usr/local/bin/claude-agent-acp' : null),
    });
    expect(already.ok).toBe(true);
    expect(already.alreadyInstalled).toBe(true);
    expect(already.resolvedCommand).toBe('/usr/local/bin/claude-agent-acp');

    // 2. Installs via npm, runs mise reshim, and resolves from refreshed PATH
    let installed = false;
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const okInstall = await installLocalAgentAdapter('codex', {
      homeDir: '/home/tester',
      resolvePathFn: async () => '/usr/local/bin:/home/tester/.local/share/mise/shims',
      lookPathFn: async (cmd) => {
        if (cmd === 'codex-acp') return installed ? '/home/tester/.local/share/mise/shims/codex-acp' : null;
        if (cmd === 'npm') return '/usr/local/bin/npm';
        if (cmd === 'mise') return '/usr/local/bin/mise';
        return null;
      },
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        if (file === '/usr/local/bin/npm' && args[0] === 'install') {
          installed = true;
        }
        return { stdout: '', stderr: '' };
      },
    });
    expect(okInstall.ok).toBe(true);
    expect(okInstall.alreadyInstalled).toBe(false);
    expect(okInstall.resolvedCommand).toBe('/home/tester/.local/share/mise/shims/codex-acp');
    expect(calls).toEqual([
      { file: '/usr/local/bin/npm', args: ['install', '-g', '@zed-industries/codex-acp'] },
      { file: '/usr/local/bin/mise', args: ['reshim'] },
    ]);

    // 3. Falls back to npm prefix -g when PATH lookup still misses
    const prefixInstall = await installLocalAgentAdapter('claude-code', {
      pathEnv: '/usr/local/bin',
      lookPathFn: async (cmd) => (cmd === 'npm' ? '/usr/local/bin/npm' : null),
      execFileFn: async (_file, args) => {
        if (args[0] === 'prefix') return { stdout: '/opt/node\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      accessFn: async (target) => {
        if (target !== '/opt/node/bin/claude-agent-acp') throw new Error('ENOENT');
      },
    });
    expect(prefixInstall.ok).toBe(true);
    expect(prefixInstall.resolvedCommand).toBe('/opt/node/bin/claude-agent-acp');

    // 4. Missing npm or failing install returns structured error
    const missingNpm = await installLocalAgentAdapter('codex', {
      pathEnv: '/usr/bin',
      lookPathFn: async () => null,
    });
    expect(missingNpm.ok).toBe(false);
    expect(missingNpm.message).toContain('npm');

    const failedInstall = await installLocalAgentAdapter('codex', {
      pathEnv: '/usr/local/bin',
      lookPathFn: async (cmd) => (cmd === 'npm' ? '/usr/local/bin/npm' : null),
      execFileFn: async () => {
        const err = new Error('exit 1') as Error & { stderr: string };
        err.stderr = 'EACCES permission denied';
        throw err;
      },
    });
    expect(failedInstall.ok).toBe(false);
    expect(failedInstall.stderr).toContain('EACCES');
  });

  it('fetches ACP registry and falls back gracefully on error or invalid payload', async () => {
    const remote = await fetchAcpRegistry({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            agents: [{ id: 'custom-acp', name: 'Custom ACP', version: '1.2.3', command: 'custom-acp' }],
          }),
          { status: 200 },
        ),
    });
    expect(remote.source).toBe('remote');
    expect(remote.entries).toHaveLength(1);
    expect(remote.entries[0]?.id).toBe('custom-acp');

    const fallback = await fetchAcpRegistry({
      fetchFn: async () => {
        throw new Error('network offline');
      },
    });
    expect(fallback.source).toBe('fallback');
    expect(fallback.error).toContain('network offline');
    expect(fallback.entries.length).toBe(LOCAL_AGENT_PRESETS.length);
  });

  it('manages AcpAgentPool lifecycle (getOrCreate, capacity, listActiveSessions, close)', async () => {
    const pool = createAcpAgentPool();
    const entry: AcpAgentEntry = {
      id: 'agent-a',
      name: 'Agent A',
      enabled: true,
      command: 'agent-a',
      args: [],
      envPassthrough: ['PATH'],
      cwdPolicy: 'workspace',
      initTimeoutMs: 5_000,
      promptTimeoutMs: 10_000,
      idleTimeoutMs: 5_000,
      permission: {
        mode: 'ask',
        allowRead: true,
        allowSearch: false,
        allowFetch: false,
        allowWrite: false,
        allowExecute: false,
      },
    };

    const h1 = pool.getOrCreate(entry, {
      maxConcurrentSessions: 1,
      endpointFactory: createFakeEndpoint,
    });
    const h2 = pool.getOrCreate(entry, {
      maxConcurrentSessions: 1,
      endpointFactory: createFakeEndpoint,
    });
    expect(h1).toBe(h2);

    const h3 = pool.getOrCreate(
      { ...entry, args: ['--v2'] },
      { maxConcurrentSessions: 1, endpointFactory: createFakeEndpoint },
    );
    expect(h3).not.toBe(h1);

    expect(pool.hasSessionCapacity('agent-a', 's1')).toBe(true);
    await h1.run({ sessionId: 's1', input: 'ping' });
    expect(pool.hasSessionCapacity('agent-a', 's1')).toBe(true);

    const active = pool.listActiveSessions();
    expect(active).toEqual([{ agentId: 'agent-a', sessionId: 's1', remoteSessionId: 'remote_pool_1' }]);

    await pool.closeSession('s1');
    expect(pool.listActiveSessions()).toHaveLength(0);

    await h1.run({ sessionId: 's2', input: 'ping' });
    expect(pool.listActiveSessions()).toHaveLength(1);

    await pool.closeAgent('agent-a');
    expect(pool.listActiveSessions()).toHaveLength(0);

    await pool.closeAll();
  });
});
