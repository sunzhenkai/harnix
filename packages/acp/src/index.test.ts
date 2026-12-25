import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isHarnixError, type HarnessDebugEvent, type HarnessEvent } from '@harnix/core';
import {
  AcpAgentPool,
  AcpClient,
  AcpHarness,
  JsonRpcConn,
  collectDescendantProcessTargets,
  createProcessLivenessProbe,
  evaluateProcessActivity,
  extractModelsFromSessionPayload,
  isTtyReadWchan,
  listAcpAgentModels,
  parseLinuxProcStat,
  parseLinuxProcStatDetailed,
  parsePsCpuTimeCentiseconds,
  probeAcpAgent,
  sanitizeProcessCommand,
} from './index.js';

const MOCK_ACP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnCount = 0;
let lastSessionParams = null;
let cancelReceived = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'mock-acp-agent', version: '0.1.0' }
      }
    });
  } else if (msg.method === 'session/new') {
    lastSessionParams = msg.params;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'remote_sess_1' } });
  } else if (msg.method === 'session/cancel') {
    cancelReceived = true;
  } else if (msg.method === 'session/prompt') {
    turnCount += 1;
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? '';

    if (text === '__HANG__') {
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'analyzing...' } }
      }
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Check workspace', priority: 'high', status: 'in_progress' }]
        }
      }
    });

    send({
      jsonrpc: '2.0',
      id: 900 + turnCount,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'tc_perm_1', title: 'Read file', kind: 'read' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
        ]
      }
    });

    const onPermReply = (replyLine) => {
      const reply = JSON.parse(replyLine);
      if (reply.id === 900 + turnCount) {
        rl.off('line', onPermReply);
        const allowed = reply.result?.outcome?.outcome === 'selected' && reply.result?.outcome?.optionId === 'allow_once';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_1',
              title: 'Read file',
              name: 'read_file',
              kind: 'read',
              status: 'running'
            }
          }
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_1',
              name: 'read_file',
              status: 'completed',
              rawOutput: allowed ? 'ok' : 'denied'
            }
          }
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'ACP turn ' + turnCount + ' (' + (allowed ? 'allowed' : 'denied') + ') cwd=' + (lastSessionParams?.cwd ?? '') + ' mcp=' + (lastSessionParams?.mcpServers?.length ?? 0) + ': ' + text
              }
            }
          }
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    };
    rl.on('line', onPermReply);
  }
});
`;

describe('@harnix/acp', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function writeMockAgent(): Promise<{ dir: string; agentFile: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-test-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'mock-agent.mjs');
    await fs.writeFile(agentFile, MOCK_ACP_SCRIPT, 'utf8');
    return { dir, agentFile };
  }

  it('connects to an ACP agent, forwards session cwd and mcpServers, maps updates, and handles permissions', async () => {
    const { dir, agentFile } = await writeMockAgent();
    const sessionCwd = path.join(dir, 'workspace');
    await fs.mkdir(sessionCwd, { recursive: true });

    const harness = new AcpHarness({
      agent: {
        command: process.execPath,
        args: [agentFile],
        mcpServers: [{ name: 'wiki', url: 'http://localhost:9000/mcp' }],
      },
    });

    const session = await harness.createSession({ cwd: sessionCwd });
    const events: HarnessEvent[] = [];

    const first = await session.send('hello', {
      onEvent: (e) => void events.push(e),
      onPermission: () => ({ outcome: 'allow', optionId: 'allow_once' }),
    });

    expect(first.text).toBe(`ACP turn 1 (allowed) cwd=${sessionCwd} mcp=1: hello`);
    expect(first.thinking).toBe('analyzing...');
    expect(events.some((e) => e.type === 'plan.updated')).toBe(true);
    expect(events.some((e) => e.type === 'tool.completed' && e.content === 'ok')).toBe(true);

    const second = await session.send('again', {
      onPermission: () => ({ outcome: 'deny', optionId: 'reject_once' }),
    });
    expect(second.text).toBe(`ACP turn 2 (denied) cwd=${sessionCwd} mcp=1: again`);
    expect(session.history()).toHaveLength(8);
    expect(session.history().some((m) => m.role === 'tool' && m.content === 'ok')).toBe(true);
    expect(first.metadata?.['acpSessionId']).toBe('remote_sess_1');
    expect(harness.getRemoteSessionId(session.id)).toBe('remote_sess_1');

    await session.close();
    await harness.close();
  });

  it('cancels an in-flight ACP prompt when AbortSignal fires', async () => {
    const { agentFile } = await writeMockAgent();
    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile] },
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    try {
      await harness.run({ input: '__HANG__' }, { signal: controller.signal });
      expect.unreachable('should have thrown CANCELLED');
    } catch (error) {
      expect(isHarnixError(error, 'CANCELLED')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('times out an idle ACP prompt cleanly', async () => {
    const { agentFile } = await writeMockAgent();
    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 80 },
    });

    try {
      await harness.run({ input: '__HANG__' });
      expect.unreachable('should have thrown TIMEOUT');
    } catch (error) {
      expect(isHarnixError(error, 'TIMEOUT')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('enforces maxConcurrentSessions, supports closeSession/hasSessionCapacity, and probes ACP agent', async () => {
    const { agentFile } = await writeMockAgent();
    const probe = await probeAcpAgent({ command: process.execPath, args: [agentFile] });
    expect(probe.ok).toBe(true);
    expect(probe.agentName).toBe('mock-acp-agent');

    const harness = new AcpHarness({
      maxConcurrentSessions: 1,
      agent: {
        command: process.execPath,
        args: [agentFile],
        envPassthrough: ['PATH'],
      },
    });

    expect(harness.hasSessionCapacity('s1')).toBe(true);
    await harness.run({ sessionId: 's1', input: 'hello' });
    expect(harness.hasSessionCapacity('s1')).toBe(true);
    expect(harness.hasSessionCapacity('s2')).toBe(false);

    await expect(harness.run({ sessionId: 's2', input: 'blocked' })).rejects.toThrowError(/concurrency limit/);

    await harness.closeSession('s1');
    expect(harness.hasSessionCapacity('s2')).toBe(true);
    await harness.close();
  });

  it('restarts ACP session once on pre-token failure and emits debug event', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-restart-'));
    tempDirs.push(dir);
    const flagFile = path.join(dir, 'restarted.flag');
    const flakyScript = path.join(dir, 'flaky-agent.mjs');
    await fs.writeFile(
      flakyScript,
      `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'flaky', version: '1.0' } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'rs_1' } });
  } else if (msg.method === 'session/prompt') {
    if (!fs.existsSync(${JSON.stringify(flagFile)})) {
      fs.writeFileSync(${JSON.stringify(flagFile)}, '1');
      process.exit(1);
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'rs_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [flakyScript] },
    });
    const debugEvents: HarnessDebugEvent[] = [];
    const res = await harness.run(
      { sessionId: 'flaky_s1', input: 'hi' },
      { onDebug: (e) => debugEvents.push(e) },
    );
    expect(res.text).toBe('recovered');
    expect(debugEvents.some((e) => e.phase === 'acp_process_restart')).toBe(true);
    await harness.close();
  });

  it('does not hit idleTimeoutMs while awaiting HITL permission decision', async () => {
    const { agentFile } = await writeMockAgent();
    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 60 },
    });

    const result = await harness.run(
      { input: 'hitl-wait' },
      {
        onPermission: async () => {
          await new Promise((r) => setTimeout(r, 150));
          return { outcome: 'allow', optionId: 'allow_once' };
        },
      },
    );

    expect(result.text).toContain('hitl-wait');
    expect(result.text).toContain('(allowed)');
    await harness.close();
  });

  it('supports session/load resume with fallback, attachments, and command/mode/config events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-v2-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'v2-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
let activeSid = '';
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'v2-agent', version: '2.0' }
      }
    });
  } else if (msg.method === 'session/load') {
    if (msg.params.sessionId === 'bad_sid') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session expired' } });
    } else {
      activeSid = msg.params.sessionId;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  } else if (msg.method === 'session/new') {
    activeSid = 'fresh_sid';
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: activeSid } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'plan', description: 'Create plan', input: { hint: 'goal' } }]
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'current_mode_update', currentModeId: 'architect' } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', value: 'sonnet' }] } }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'sid=' + sid + ' blocks=' + msg.params.prompt.length + ' prompt=' + msg.params.prompt[0].text }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile] },
    });
    const events: HarnessEvent[] = [];
    const resumed = await harness.run(
      {
        input: 'continue',
        history: [{ role: 'user', content: 'old' }],
        attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
        metadata: { acpSessionId: 'saved_sid_42' },
      },
      { onEvent: (e) => void events.push(e) },
    );

    expect(resumed.text).toBe('sid=saved_sid_42 blocks=2 prompt=continue');
    expect(resumed.metadata?.['acpSessionId']).toBe('saved_sid_42');
    expect(events.some((e) => e.type === 'agent.commands_updated' && e.commands[0]?.name === 'plan')).toBe(true);
    expect(events.some((e) => e.type === 'agent.mode_updated' && e.modeId === 'architect')).toBe(true);
    expect(events.some((e) => e.type === 'agent.config_updated' && e.options.length === 1)).toBe(true);

    const fallback = await harness.run({
      input: 'retry',
      history: [{ role: 'user', content: 'old' }],
      metadata: { acpSessionId: 'bad_sid' },
    });
    expect(fallback.metadata?.['acpSessionId']).toBe('fresh_sid');
    expect(fallback.text).toContain('[Conversation History]');
    await harness.close();
  });

  it('includes stderr tail in probeAcpAgent failure diagnostics', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-probe-err-'));
    tempDirs.push(dir);
    const badScript = path.join(dir, 'bad-agent.mjs');
    await fs.writeFile(
      badScript,
      `process.stderr.write('missing ANTHROPIC_API_KEY\\n'); process.exit(1);`,
      'utf8',
    );

    const probe = await probeAcpAgent({ command: process.execPath, args: [badScript] });
    expect(probe.ok).toBe(false);
    expect(probe.code).toBe('initialize_failed');
    expect(probe.stderr).toContain('missing ANTHROPIC_API_KEY');
    expect(probe.message).toContain('missing ANTHROPIC_API_KEY');
  });

  it('handles JSON-RPC lines larger than 1 MiB and respects maxLineBytes', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const conn = new JsonRpcConn({ stdin, stdout });

    const notifications: unknown[] = [];
    conn.setNotificationHandler((_method, params) => notifications.push(params));

    const bigText = 'x'.repeat(1_500_000);
    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { text: bigText } })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    expect(notifications).toHaveLength(1);
    expect((notifications[0] as { text: string }).text.length).toBe(1_500_000);

    const smallStdin = new PassThrough();
    const smallStdout = new PassThrough();
    const smallConn = new JsonRpcConn({ stdin: smallStdin, stdout: smallStdout }, { maxLineBytes: 128 });
    const callPromise = smallConn.call('initialize', {});
    smallStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pad: 'y'.repeat(200) } })}\n`);
    await expect(callPromise).rejects.toThrowError(/128 byte limit/);
  });

  it('extractModelsFromSessionPayload parses configOptions, grouped options, legacy models, and priority', () => {
    const grouped = extractModelsFromSessionPayload({
      configOptions: [
        { id: 'mode', category: 'mode', currentValue: 'code', options: [{ value: 'code', name: 'Code' }] },
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'sonnet',
          options: [
            {
              name: 'Anthropic',
              options: [
                { value: 'sonnet', name: 'Claude Sonnet', description: 'Balanced' },
                { value: 'opus', name: 'Claude Opus' },
              ],
            },
          ],
        },
      ],
      models: {
        currentModelId: 'legacy-m',
        availableModels: [{ modelId: 'legacy-m', name: 'Legacy M' }],
      },
    });
    expect(grouped).toEqual({
      currentModelId: 'sonnet',
      source: 'config_option',
      configId: 'model',
      availableModels: [
        { id: 'sonnet', name: 'Claude Sonnet', description: 'Balanced', group: 'Anthropic' },
        { id: 'opus', name: 'Claude Opus', group: 'Anthropic' },
      ],
    });

    const flat = extractModelsFromSessionPayload({
      configOptions: [
        {
          id: 'model_cfg',
          category: 'model',
          currentValue: 'm1',
          options: [
            { value: 'm1', name: 'Model 1' },
            { value: 'm2', name: 'Model 2' },
          ],
        },
      ],
    });
    expect(flat.configId).toBe('model_cfg');
    expect(flat.availableModels.map((m) => m.id)).toEqual(['m1', 'm2']);

    const legacy = extractModelsFromSessionPayload({
      models: {
        currentModelId: 'claude-sonnet-4',
        availableModels: [
          { modelId: 'claude-sonnet-4', name: 'Sonnet 4' },
          { modelId: 'claude-opus-4', name: 'Opus 4', description: 'Flagship' },
        ],
      },
    });
    expect(legacy).toEqual({
      currentModelId: 'claude-sonnet-4',
      source: 'legacy_models',
      availableModels: [
        { id: 'claude-sonnet-4', name: 'Sonnet 4' },
        { id: 'claude-opus-4', name: 'Opus 4', description: 'Flagship' },
      ],
    });
  });

  it('lists and switches models via legacy models and session/set_model', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-models-legacy-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'legacy-models-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = 'sonnet';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess_legacy_1',
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: 'sonnet', name: 'Claude Sonnet' },
            { modelId: 'opus', name: 'Claude Opus' }
          ]
        }
      }
    });
  } else if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'model=' + currentModel } }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const listed = await listAcpAgentModels({ command: process.execPath, args: [agentFile] });
    expect(listed.ok).toBe(true);
    expect(listed.models.currentModelId).toBe('sonnet');
    expect(listed.models.availableModels.map((m) => m.id)).toEqual(['sonnet', 'opus']);

    const realHarness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile] },
    });
    const res1 = await realHarness.run({
      sessionId: 's1',
      input: 'hi',
      metadata: { acpModel: 'opus' },
    });
    expect(res1.text).toBe('model=opus');
    expect(res1.metadata?.['acpModels']).toEqual({
      currentModelId: 'opus',
      source: 'legacy_models',
      availableModels: [
        { id: 'sonnet', name: 'Claude Sonnet' },
        { id: 'opus', name: 'Claude Opus' },
      ],
    });

    const switched = await realHarness.setSessionModel('s1', 'sonnet');
    expect(switched?.currentModelId).toBe('sonnet');
    const res2 = await realHarness.run({ sessionId: 's1', input: 'hi2' });
    expect(res2.text).toBe('model=sonnet');
    await realHarness.close();
  });

  it('lists and switches models via configOptions and session/set_config_option with pool caching', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-models-cfg-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'cfg-models-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = 'gpt-5';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const makeCfg = () => ([{
  id: 'model_select',
  category: 'model',
  type: 'select',
  currentValue: currentModel,
  options: [
    { value: 'gpt-5', name: 'GPT-5' },
    { value: 'o3', name: 'o3' }
  ]
}]);
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess_cfg_1', configOptions: makeCfg() }
    });
  } else if (msg.method === 'session/set_config_option') {
    currentModel = msg.params.value;
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeCfg() } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cfg=' + currentModel } }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const pool = new AcpAgentPool();
    const entry = {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      command: process.execPath,
      args: [agentFile],
      envPassthrough: ['PATH'],
      cwdPolicy: 'session' as const,
      initTimeoutMs: 15000,
      promptTimeoutMs: 120000,
      idleTimeoutMs: 120000,
      permission: {
        mode: 'ask' as const,
        allowRead: true,
        allowSearch: true,
        allowFetch: false,
        allowWrite: false,
        allowExecute: false,
      },
    };

    const harness = pool.getOrCreate(entry);
    const res = await harness.run({
      sessionId: 'sess-pool-1',
      input: 'hello',
      metadata: { acpModel: 'o3' },
    });
    expect(res.text).toBe('cfg=o3');

    const cached = await pool.listModels(entry);
    expect(cached.ok).toBe(true);
    expect(cached.models.source).toBe('config_option');
    expect(cached.models.configId).toBe('model_select');
    expect(cached.models.currentModelId).toBe('o3');
    expect(cached.models.availableModels.map((m) => m.id)).toEqual(['gpt-5', 'o3']);

    await pool.closeAll();
  });

  it('lazily calls authenticate on -32000 auth error during session/new and listAcpAgentModels', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-auth-'));
    const agentFile = path.join(tmpDir, 'mock-auth-acp.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let authenticated = false;
let authCalls = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [{ id: 'cursor_login', name: 'Cursor Login' }]
      }
    });
  } else if (msg.method === 'authenticate') {
    authCalls += 1;
    if (msg.params?.methodId === 'cursor_login') {
      authenticated = true;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown methodId' } });
    }
  } else if (msg.method === 'session/new') {
    if (!authenticated) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Authentication required: Call authenticate before starting a session' }
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess_auth_1',
        models: {
          currentModelId: 'claude-4-sonnet',
          availableModels: [{ modelId: 'claude-4-sonnet', name: 'Claude 4 Sonnet' }]
        }
      }
    });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'authCalls=' + authCalls } }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: {
        command: process.execPath,
        args: [agentFile],
        envPassthrough: ['PATH'],
        initTimeoutMs: 15_000,
        promptTimeoutMs: 15_000,
        idleTimeoutMs: 15_000,
      },
    });
    const runRes = await harness.run({ sessionId: 'auth-s1', input: 'hello' });
    expect(runRes.text).toBe('authCalls=1');
    await harness.close();

    const modelsRes = await listAcpAgentModels({
      command: process.execPath,
      args: [agentFile],
      envPassthrough: ['PATH'],
      initTimeoutMs: 15_000,
    });
    expect(modelsRes.ok).toBe(true);
    expect(modelsRes.models.currentModelId).toBe('claude-4-sonnet');
    expect(modelsRes.models.availableModels.map((m) => m.id)).toEqual(['claude-4-sonnet']);
  });

  it('supports image-only prompt without empty text block and rejects empty input without attachments', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-img-only-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'img-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'img_sid' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(msg.params.prompt) }
        }
      }
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile] },
    });
    try {
      const res = await harness.run({
        input: '',
        attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
      });
      expect(JSON.parse(res.text)).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }]);
      await expect(harness.run({ input: '   ' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    } finally {
      await harness.close();
    }
  });

  it('does not kill silent prompt while an ACP tool_call is in_progress and emits liveness events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-long-tool-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'long-tool-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'lt_sid' } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_bg_1',
          name: 'run_command',
          status: 'in_progress',
          title: 'long-task.sh'
        }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Running in background...' }
        }
      }
    });
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_bg_1',
            name: 'run_command',
            status: 'completed',
            rawOutput: 'done'
          }
        }
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' All synced.' }
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 220);
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 70, promptTimeoutMs: 5_000 },
    });
    const livenessEvents: Array<Extract<HarnessEvent, { type: 'agent.liveness' }>['liveness']> = [];
    try {
      const res = await harness.run(
        { input: 'sync fleet' },
        {
          onEvent: (e) => {
            if (e.type === 'agent.liveness') livenessEvents.push(e.liveness);
          },
        },
      );
      expect(res.text).toBe('Running in background... All synced.');
      expect(livenessEvents.some((l) => l.status === 'waiting_tool' && l.activeTools?.includes('run_command'))).toBe(
        true,
      );
      expect(livenessEvents.some((l) => l.status === 'active')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('keeps waiting when ACP child process tree is active even without tool_call events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-child-proc-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'child-proc-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'cp_sid' } });
  } else if (msg.method === 'session/prompt') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 380)'], { stdio: 'ignore' });
    child.once('exit', () => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'child finished' }
          }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 130, promptTimeoutMs: 5_000 },
    });
    const livenessEvents: Array<Extract<HarnessEvent, { type: 'agent.liveness' }>['liveness']> = [];
    try {
      const res = await harness.run(
        { input: 'run child' },
        {
          onEvent: (e) => {
            if (e.type === 'agent.liveness') livenessEvents.push(e.liveness);
          },
        },
      );
      expect(res.text).toBe('child finished');
      expect(
        livenessEvents.some((l) => l.status === 'process_active' && (l.childProcessCount ?? 0) >= 1),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('still enforces overall promptTimeoutMs as TIMEOUT even when a tool_call stays in_progress', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-hard-timeout-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'stuck-tool-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ht_sid' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc_stuck', name: 'run_command', status: 'in_progress' }
      }
    });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 60, promptTimeoutMs: 180 },
    });
    try {
      await harness.run({ input: 'hang tool' });
      expect.unreachable('should have thrown TIMEOUT');
    } catch (error) {
      expect(isHarnixError(error, 'TIMEOUT')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('parses Linux /proc stat, BSD ps cputime, and evaluates process activity thresholds', () => {
    const stat = parseLinuxProcStat(
      '4210 (Web (Content) Worker) S 100 4200 4200 0 -1 4194304 10 0 0 0 15 7 0 0 20 0 1 0 12345 0 0',
    );
    expect(stat).toEqual({ pid: 4210, ppid: 100, pgrp: 4200, state: 'S', cpuTicks: 22 });
    expect(parsePsCpuTimeCentiseconds('0:01.25')).toBe(125);
    expect(parsePsCpuTimeCentiseconds('01:02:03')).toBe(372_300);
    expect(parsePsCpuTimeCentiseconds('1-00:00:05')).toBe(8_640_500);

    // 1-tick jitter without children or stderr growth is ignored
    const jitter = evaluateProcessActivity(
      { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 0 },
      { alive: true, childProcessCount: 0, cpuTicks: 11, stderrBytes: 0 },
    );
    expect(jitter.hasActivity).toBe(false);

    // Sustained CPU delta or child process or stderr output counts as active
    expect(
      evaluateProcessActivity(
        { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 0 },
        { alive: true, childProcessCount: 0, cpuTicks: 14, stderrBytes: 0 },
      ).hasActivity,
    ).toBe(true);
    expect(
      evaluateProcessActivity(
        { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 0 },
        { alive: true, childProcessCount: 1, cpuTicks: 10, stderrBytes: 0 },
      ).hasActivity,
    ).toBe(true);
    expect(
      evaluateProcessActivity(
        { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 0 },
        { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 32 },
      ).hasActivity,
    ).toBe(true);
    expect(
      evaluateProcessActivity(
        { alive: true, childProcessCount: 0, cpuTicks: 10, stderrBytes: 0 },
        { alive: false, stderrBytes: 0 },
      ).alive,
    ).toBe(false);
  });

  it('emits suspected_stuck without cancelling when idleTimeoutAction=warn and clears on resumed activity', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-warn-mode-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'slow-silent-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let cancelled = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'warn_sid_42' } });
  } else if (msg.method === 'session/cancel') {
    cancelled = true;
  } else if (msg.method === 'session/prompt') {
    process.stderr.write('waiting on remote lock\\n');
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: cancelled ? 'WAS_CANCELLED' : 'resumed cleanly' } }
        }
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }, 450);
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: {
        command: process.execPath,
        args: [agentFile],
        promptTimeoutMs: 0,
        idleTimeoutMs: 80,
        idleTimeoutAction: 'warn',
      },
    });
    const boundSessions: string[] = [];
    const livenessEvents: Array<Extract<HarnessEvent, { type: 'agent.liveness' }>['liveness']> = [];
    try {
      const res = await harness.run(
        { sessionId: 'local_warn_1', input: 'take your time' },
        {
          onEvent: (ev) => {
            if (ev.type === 'agent.session_bound') boundSessions.push(ev.remoteSessionId);
            if (ev.type === 'agent.liveness') livenessEvents.push(ev.liveness);
          },
        },
      );
      expect(res.text).toBe('resumed cleanly');
      expect(boundSessions).toEqual(['warn_sid_42']);
      const stuckEv = livenessEvents.find((l) => l.status === 'suspected_stuck');
      expect(stuckEv).toBeDefined();
      expect(stuckEv?.processAlive).toBe(true);
      expect(stuckEv?.stderrTail).toContain('waiting on remote lock');
      const activeEv = livenessEvents.find((l) => l.status === 'active');
      expect(activeEv).toBeDefined();
    } finally {
      await harness.close();
    }
  });

  it('emits agent.session_bound and attaches acpSessionId + timeoutKind in error details on hard timeout', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-early-session-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'early-bound-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'remote_before_timeout' } });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', name: 'run_command', status: 'in_progress' }
      }
    });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 60, promptTimeoutMs: 160 },
    });
    const bound: string[] = [];
    try {
      await harness.run(
        { sessionId: 'local_early_1', input: 'slow run' },
        {
          onEvent: (ev) => {
            if (ev.type === 'agent.session_bound') bound.push(ev.remoteSessionId);
          },
        },
      );
      expect.unreachable('should have thrown TIMEOUT');
    } catch (error) {
      expect(isHarnixError(error, 'TIMEOUT')).toBe(true);
      expect(bound).toEqual(['remote_before_timeout']);
      const details = (error as { details?: Record<string, unknown> }).details;
      expect(details?.['acpSessionId']).toBe('remote_before_timeout');
      expect(details?.['timeoutKind']).toBe('prompt_total');
      expect(details?.['toolCalls']).toBe(1);
      expect((error as Error).message).toContain('total timeout of 160ms');
    } finally {
      await harness.close();
    }
  });

  it('still fails immediately with ACP_PROCESS_ERROR when process crashes in idleTimeoutAction=warn mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-warn-crash-'));
    tempDirs.push(dir);
    const agentFile = path.join(dir, 'crash-agent.mjs');
    await fs.writeFile(
      agentFile,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'crash_sid' } });
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => process.exit(1), 60);
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: {
        command: process.execPath,
        args: [agentFile],
        promptTimeoutMs: 0,
        idleTimeoutMs: 5_000,
        idleTimeoutAction: 'warn',
      },
    });
    try {
      await harness.run({ input: 'crash me' });
      expect.unreachable('should have thrown ACP_PROCESS_ERROR');
    } catch (error) {
      expect(isHarnixError(error, 'ACP_PROCESS_ERROR')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('sanitizes process commands, recognizes TTY read wchans, parses detailed /proc stat, and distinguishes child vs parent CPU activity', () => {
    expect(
      sanitizeProcessCommand(
        'cli\0publish\0--token\0secret_tok_123\0--api-key=k_999\0MY_SECRET=abc\0https://alice:pw@example.com/repo\0Authorization: Bearer jwt_xyz',
      ),
    ).toBe(
      'cli publish --token [REDACTED] --api-key=[REDACTED] MY_SECRET=[REDACTED] https://alice:[REDACTED]@example.com/repo Authorization: Bearer [REDACTED]',
    );

    expect(isTtyReadWchan('wait_woken')).toBe(true);
    expect(isTtyReadWchan('n_tty_read')).toBe(true);
    expect(isTtyReadWchan('tty_read')).toBe(true);
    expect(isTtyReadWchan('futex_do_wait')).toBe(false);
    expect(isTtyReadWchan('0')).toBe(false);

    const detailed = parseLinuxProcStatDetailed(
      '9100 (my-cli) S 9000 9100 9100 34870 9100 4194304 10 0 0 0 15 7 0 0 20 0 8 0 9876543 0 0',
    );
    expect(detailed).toEqual({
      pid: 9100,
      ppid: 9000,
      pgrp: 9100,
      comm: 'my-cli',
      session: 9100,
      ttyNr: 34870,
      tpgid: 9100,
      state: 'S',
      cpuTicks: 22,
      startTime: '9876543',
    });

    // Parent ACP ticks slightly (cpuTicks 10 -> 15) while blocked child has 0 CPU ticks:
    // childCpuActive=false, waitingForInput=true, hasActivity=false
    const blockedChild = {
      pid: 9100,
      ppid: 9000,
      command: 'my-cli pull pkg',
      state: 'S',
      wchan: 'wait_woken',
      stdinTty: '/dev/pts/12',
      waitingForInput: true,
    };
    const waitingEval = evaluateProcessActivity(
      { alive: true, childProcessCount: 1, cpuTicks: 10, childCpuTicks: 5, stderrBytes: 0 },
      {
        alive: true,
        childProcessCount: 1,
        cpuTicks: 15,
        childCpuTicks: 5,
        stderrBytes: 0,
        waitingForInput: true,
        blockedChildren: [blockedChild],
      },
    );
    expect(waitingEval.cpuActive).toBe(true);
    expect(waitingEval.childCpuActive).toBe(false);
    expect(waitingEval.waitingForInput).toBe(true);
    expect(waitingEval.hasActivity).toBe(false);
    expect(waitingEval.blockedChildren).toEqual([blockedChild]);

    // When child itself is consuming CPU, waitingForInput clears and hasActivity=true
    const busyChildEval = evaluateProcessActivity(
      { alive: true, childProcessCount: 1, cpuTicks: 10, childCpuTicks: 5, stderrBytes: 0 },
      {
        alive: true,
        childProcessCount: 1,
        cpuTicks: 20,
        childCpuTicks: 12,
        stderrBytes: 0,
        waitingForInput: true,
        blockedChildren: [blockedChild],
      },
    );
    expect(busyChildEval.childCpuActive).toBe(true);
    expect(busyChildEval.waitingForInput).toBe(false);
    expect(busyChildEval.hasActivity).toBe(true);
  });

  it('surfaces waitingForInput and blockedChildren without misclassifying blocked child as process_active', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();

    let promptResolveMsgId: number | null = null;
    let promptSessionId = '';
    let buffer = '';
    clientToServer.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.method === 'initialize') {
            serverToClient.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })}\n`,
            );
          } else if (msg.method === 'session/new') {
            serverToClient.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'pty_sid_1' } })}\n`,
            );
          } else if (msg.method === 'session/prompt') {
            promptResolveMsgId = msg.id ?? null;
            promptSessionId = String(msg.params?.['sessionId'] ?? '');
          }
        }
        nl = buffer.indexOf('\n');
      }
    });

    const blockedChild = {
      pid: 42424,
      ppid: 42000,
      command: 'demo-cli sync --target foo',
      state: 'S',
      wchan: 'wait_woken',
      stdinTty: '/dev/pts/9',
      waitingForInput: true,
    };

    const harness = new AcpHarness({
      agent: {
        command: 'mock',
        idleTimeoutMs: 60,
        idleTimeoutAction: 'warn',
        promptTimeoutMs: 0,
      },
      endpointFactory: () => ({
        stdin: clientToServer,
        stdout: serverToClient,
        stderrTail: () => '',
        isAlive: () => true,
        probeLiveness: async (opts) => ({
          alive: true,
          childProcessCount: 1,
          cpuTicks: opts?.baseline ? 10 : 14, // parent ticks slightly
          childCpuTicks: 3, // child stays idle at 3
          stderrBytes: 0,
          ...(opts?.baseline ? {} : { waitingForInput: true, blockedChildren: [blockedChild] }),
        }),
        close: async () => {
          clientToServer.end();
          serverToClient.end();
        },
      }),
    });

    const livenessEvents: Array<Extract<HarnessEvent, { type: 'agent.liveness' }>['liveness']> = [];
    try {
      const runPromise = harness.run(
        { input: 'sync without tool_call' },
        {
          onEvent: (ev) => {
            if (ev.type === 'agent.liveness') {
              livenessEvents.push(ev.liveness);
              if (ev.liveness.status === 'suspected_stuck' && promptResolveMsgId !== null) {
                const id = promptResolveMsgId;
                promptResolveMsgId = null;
                serverToClient.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId: promptSessionId,
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: 'unblocked' },
                      },
                    },
                  })}\n`,
                );
                serverToClient.write(
                  `${JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })}\n`,
                );
              }
            }
          },
        },
      );

      const res = await runPromise;
      expect(res.text).toBe('unblocked');
      const stuckEv = livenessEvents.find((l) => l.status === 'suspected_stuck');
      expect(stuckEv).toBeDefined();
      expect(stuckEv?.waitingForInput).toBe(true);
      expect(stuckEv?.childCpuActive).toBe(false);
      expect(stuckEv?.blockedChildren).toEqual([blockedChild]);
      expect(stuckEv?.message).toContain('demo-cli sync --target foo');
      expect(stuckEv?.message).toContain('PID 42424');
      expect(livenessEvents.some((l) => l.status === 'process_active')).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('cleans up detached setsid() descendant processes on closeSession even if ACP parent exits cleanly', async () => {
    if (process.platform === 'win32') return;

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnix-acp-setsid-clean-'));
    tempDirs.push(dir);
    const pidFile = path.join(dir, 'grandchild.pid');
    const agentFile = path.join(dir, 'setsid-agent.mjs');

    await fs.writeFile(
      agentFile,
      `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('close', () => {
  // Simulate an ACP parent exiting cleanly on EOF while leaving behind a detached setsid() PTY child
  process.exit(0);
});

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'setsid_sid' } });
  } else if (msg.method === 'session/prompt') {
    // detached: true calls setsid() on POSIX -> separate session and PGID != parent PGID
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), 'utf8');
    grand.unref();
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc_setsid', name: 'run_command', status: 'in_progress' }
      }
    });
  }
});
`,
      'utf8',
    );

    const harness = new AcpHarness({
      agent: { command: process.execPath, args: [agentFile], idleTimeoutMs: 5_000, promptTimeoutMs: 0 },
    });

    const controller = new AbortController();
    let grandchildPid = 0;
    try {
      const runPromise = harness.run(
        { sessionId: 'sess_setsid_cleanup', input: 'spawn setsid child' },
        { signal: controller.signal },
      );

      // Wait until detached grandchild pid is written and alive
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          const raw = await fs.readFile(pidFile, 'utf8');
          const parsed = Number.parseInt(raw.trim(), 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            grandchildPid = parsed;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(grandchildPid).toBeGreaterThan(0);

      // Verify grandchild is alive before cancel
      let aliveBefore = false;
      try {
        process.kill(grandchildPid, 0);
        aliveBefore = true;
      } catch {
        aliveBefore = false;
      }
      expect(aliveBefore).toBe(true);

      // Abort the prompt -> triggers closeSession() -> must terminate the detached setsid() grandchild too
      controller.abort();
      await expect(runPromise).rejects.toMatchObject({ code: 'CANCELLED' });

      // Wait briefly for OS reaping
      let aliveAfter = true;
      const deadDeadline = Date.now() + 2000;
      while (Date.now() < deadDeadline) {
        try {
          process.kill(grandchildPid, 0);
          await new Promise((r) => setTimeout(r, 40));
        } catch {
          aliveAfter = false;
          break;
        }
      }
      expect(aliveAfter).toBe(false);
    } finally {
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
      await harness.close();
    }
  });

  it('detects a real Linux PTY-blocked child process via /proc wchan and fd/0 probe', async () => {
    if (process.platform !== 'linux') return;

    const { spawn } = await import('node:child_process');
    // Spawn a Python helper that opens a real PTY and runs `sh -c "read dummy"` as foreground PTY leader
    const ptyParent = spawn(
      'python3',
      [
        '-c',
        [
          'import os, pty, time, sys',
          'pid, fd = pty.fork()',
          'if pid == 0:',
          '    os.execvp("sh", ["sh", "-c", "read _orc_pty_prompt_wait"])',
          'sys.stdout.write(f"READY:{pid}\\n")',
          'sys.stdout.flush()',
          'time.sleep(15)',
        ].join('\n'),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let childReady = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('PTY child did not start')), 3000);
        ptyParent.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('READY:')) {
            childReady = true;
            clearTimeout(timer);
            resolve();
          }
        });
        ptyParent.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`PTY helper exited early with code ${code}`));
        });
      });

      // Allow sh to settle into TTY read syscall
      await new Promise((r) => setTimeout(r, 150));

      const probe = createProcessLivenessProbe(ptyParent.pid, {
        isAlive: () => ptyParent.exitCode === null && !ptyParent.killed,
        getStderrBytes: () => 0,
      });

      const baseline = await probe({ baseline: true });
      await new Promise((r) => setTimeout(r, 100));
      const curr = await probe();
      const evalRes = evaluateProcessActivity(baseline, curr);

      expect(childReady).toBe(true);
      expect(curr.alive).toBe(true);
      expect(curr.childProcessCount).toBeGreaterThanOrEqual(1);
      expect(curr.waitingForInput).toBe(true);
      expect(evalRes.waitingForInput).toBe(true);
      expect(evalRes.hasActivity).toBe(false);
      expect(evalRes.blockedChildren?.length).toBeGreaterThanOrEqual(1);
      const leaf = evalRes.blockedChildren![0]!;
      expect(leaf.waitingForInput).toBe(true);
      expect(leaf.stdinTty).toMatch(/^\/dev\/pts\/\d+$/u);
      expect(leaf.command).toContain('_orc_pty_prompt_wait');

      // Also verify collectDescendantProcessTargets finds the setsid() PTY child
      const targets = await collectDescendantProcessTargets(ptyParent.pid);
      expect(targets.some((t) => t.pid === leaf.pid)).toBe(true);
    } finally {
      try {
        const targets = await collectDescendantProcessTargets(ptyParent.pid);
        for (const t of targets) {
          try {
            process.kill(t.pid, 'SIGKILL');
          } catch {
            // ignore
          }
        }
        ptyParent.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });

  it('emits early waiting_tool with waitingForInput after two consecutive silent PTY probes well before idleTimeoutMs', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    let promptMsgId: number | null = null;
    let buf = '';

    clientToServer.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.method === 'initialize') {
            serverToClient.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })}\n`,
            );
          } else if (msg.method === 'session/new') {
            serverToClient.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'early_pty_sid' } })}\n`,
            );
          } else if (msg.method === 'session/prompt') {
            promptMsgId = msg.id ?? null;
            serverToClient.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'early_pty_sid',
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc_early_1',
                    name: 'run_command',
                    status: 'in_progress',
                    title: 'cli sync pkg',
                  },
                },
              })}\n`,
            );
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    const blocked = {
      pid: 77777,
      ppid: 77700,
      command: 'cli sync pkg',
      state: 'S',
      wchan: 'wait_woken',
      stdinTty: '/dev/pts/3',
      waitingForInput: true,
    };
    let probeCalls = 0;
    const client = new AcpClient(
      {
        stdin: clientToServer,
        stdout: serverToClient,
        stderrTail: () => '',
        isAlive: () => true,
        probeLiveness: async (opts) => {
          if (opts?.baseline) {
            return { alive: true, childProcessCount: 1, cpuTicks: 10, childCpuTicks: 2, stderrBytes: 0 };
          }
          probeCalls += 1;
          return {
            alive: true,
            childProcessCount: 1,
            cpuTicks: 10,
            childCpuTicks: 2,
            stderrBytes: 0,
            waitingForInput: true,
            blockedChildren: [blocked],
          };
        },
        close: async () => {
          clientToServer.end();
          serverToClient.end();
        },
      },
      {
        idleTimeoutMs: 5_000,
        idleTimeoutAction: 'warn',
        livenessRecheckCapMs: 35,
      },
    );

    const emitted: Array<import('@harnix/core').HarnessLivenessInfo> = [];
    const startedAt = Date.now();
    try {
      await client.initialize();
      const sid = await client.newSession('/tmp');
      const stopReason = await client.prompt(sid, 'run cli', {
        onLiveness: (info) => {
          emitted.push(info);
          if (info.waitingForInput && promptMsgId !== null) {
            const id = promptMsgId;
            promptMsgId = null;
            serverToClient.write(
              `${JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })}\n`,
            );
          }
        },
      });
      expect(stopReason).toBe('end_turn');
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(probeCalls).toBeGreaterThanOrEqual(2);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.status).toBe('waiting_tool');
      expect(emitted[0]?.waitingForInput).toBe(true);
      expect(emitted[0]?.blockedChildren).toEqual([blocked]);
    } finally {
      await client.close();
    }
  });
});
