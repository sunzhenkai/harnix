import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AcpAgentEntry } from '@harnix/core';
import {
  createAcpAgentPool,
  discoverLocalAgents,
  fetchAcpRegistry,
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

    expect(codex?.status).toBe('cli_only');
    expect(codex?.resolvedCommand).toBeNull();
    expect(codex?.resolvedCliPath).toBe('/usr/local/bin/codex');
    expect(codex?.suggestedEntry.enabled).toBe(false);

    expect(gemini?.status).toBe('cli_only');
    expect(gemini?.configDirFound).toBe(true);

    expect(goose?.status).toBe('not_found');
    expect(goose?.installHint).toBeTruthy();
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
