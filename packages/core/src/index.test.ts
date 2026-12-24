import { describe, expect, it } from 'vitest';
import {
  assertCapabilities,
  AsyncEventQueue,
  createPermissionHandlerForMode,
  createPolicyPermissionHandler,
  defaultHarnixSettings,
  HarnixError,
  InMemoryHarnessSession,
  isHarnixError,
  normalizeHarnixSettings,
  redactAcpAgents,
  runToolLoop,
  streamFromRun,
  toHarnixError,
  type Harness,
  type HarnessCapabilities,
  type HarnessDebugEvent,
  type HarnessEvent,
  HarnessEventEmitter,
} from './index.js';

describe('@harnix/core', () => {
  it('validates required harness capabilities', () => {
    const caps: HarnessCapabilities = {
      id: 'test',
      name: 'Test Harness',
      version: '0.1.0',
      supported: ['streaming', 'tools'],
    };

    expect(() => assertCapabilities(caps, ['streaming'])).not.toThrow();
    expect(() => assertCapabilities(caps, ['streaming', 'plan'])).toThrowError(HarnixError);

    try {
      assertCapabilities(caps, ['plan']);
    } catch (error) {
      expect(isHarnixError(error, 'CAPABILITY_MISSING')).toBe(true);
    }
  });

  it('converts callback runs into AsyncIterable event streams', async () => {
    const events: HarnessEvent[] = [];
    const iterable = streamFromRun(
      { input: 'hello' },
      undefined,
      async (req, opts) => {
        const emitter = new HarnessEventEmitter('run_1', req.sessionId, opts.onEvent);
        await emitter.emit({ type: 'run.started', harnessId: 'mock' });
        await emitter.emit({ type: 'text.delta', text: 'hi' });
        const result = {
          runId: 'run_1',
          text: 'hi',
          stopReason: 'completed' as const,
          messages: [
            { role: 'user' as const, content: req.input },
            { role: 'assistant' as const, content: 'hi' },
          ],
          usage: { turns: 1 },
        };
        await emitter.emit({ type: 'run.completed', result });
        return result;
      },
    );

    for await (const event of iterable) {
      events.push(event);
    }

    expect(events.map((e) => e.type)).toEqual(['run.started', 'text.delta', 'run.completed']);
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3]);
  });

  it('maintains multi-turn conversation history in InMemoryHarnessSession', async () => {
    const mockHarness: Harness = {
      capabilities: { id: 'mock', name: 'Mock', version: '0.1.0', supported: ['sessions'] },
      async run(req) {
        const priorCount = req.history?.length ?? 0;
        const text = `reply:${req.input}:prior=${priorCount}`;
        return {
          runId: 'r1',
          sessionId: req.sessionId,
          text,
          stopReason: 'completed',
          messages: [
            { role: 'user', content: req.input },
            { role: 'assistant', content: text },
          ],
          usage: { turns: 1 },
        };
      },
      stream(req, opts) {
        return streamFromRun(req, opts, (r) => this.run(r, opts));
      },
    };

    const session = new InMemoryHarnessSession(mockHarness, { sessionId: 'sess_1' });
    const first = await session.send('one');
    const second = await session.send('two');

    expect(first.text).toBe('reply:one:prior=0');
    expect(second.text).toBe('reply:two:prior=2');
    expect(session.history()).toHaveLength(4);
    await session.close();
    await expect(session.send('three')).rejects.toThrowError(HarnixError);
  });

  it('normalizes unknown errors and handles AsyncEventQueue failure', async () => {
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    expect(toHarnixError(aborted).code).toBe('CANCELLED');

    const queue = new AsyncEventQueue<number>();
    queue.push(1);
    queue.fail(new Error('boom'));
    const iter = queue[Symbol.asyncIterator]();
    expect(await iter.next()).toEqual({ value: 1, done: false });
    await expect(iter.next()).rejects.toThrow('boom');
  });

  it('normalizes and validates HarnixSettings with ACP security invariants', () => {
    const defaults = defaultHarnixSettings();
    expect(defaults.defaultKind).toBe('native');
    expect(normalizeHarnixSettings()).toEqual(defaults);

    expect(() =>
      normalizeHarnixSettings({
        acp: {
          agents: {
            bad: { id: 'bad', name: 'Bad', command: 'claude', env: { SECRET: '1' } },
          },
        },
      }),
    ).toThrowError(HarnixError);

    expect(() =>
      normalizeHarnixSettings({
        acp: {
          agents: {
            bad: { id: 'bad', name: 'Bad', command: 'claude', args: ['--api-key', 'sk-123'] },
          },
        },
      }),
    ).toThrowError(HarnixError);

    expect(() =>
      normalizeHarnixSettings({
        acp: {
          defaults: { readonlyOnly: true },
          agents: {
            bad: { id: 'bad', name: 'Bad', command: 'claude', permission: { allowWrite: true } },
          },
        },
      }),
    ).toThrowError(HarnixError);

    const valid = normalizeHarnixSettings({
      defaultKind: 'pi',
      pi: { reasoning: true, contextWindow: 65536 },
      acp: {
        defaultAgentId: 'claude',
        agents: {
          claude: {
            id: 'claude',
            name: 'Claude Code',
            enabled: true,
            command: 'claude',
            envPassthrough: ['PATH', 'CUSTOM_VAR_1'],
          },
        },
      },
    });
    expect(valid.pi.reasoning).toBe(true);
    const redacted = redactAcpAgents(valid.acp, { PATH: '/usr/bin' });
    expect(redacted[0]?.envPassthrough).toEqual([
      { name: 'PATH', present: true },
      { name: 'CUSTOM_VAR_1', present: false },
    ]);
  });

  it('preserves per-implementation model bindings across defaultKind switches and strips blanks', () => {
    const step1 = normalizeHarnixSettings({
      defaultKind: 'native',
      native: {
        providerInstanceId: ' inst_openai ',
        model: ' gpt-5 ',
        maxTurns: 12,
      },
      pi: {
        providerInstanceId: 'inst_anthropic',
        model: 'claude-sonnet-4',
        reasoning: true,
      },
    });
    expect(step1.native.providerInstanceId).toBe('inst_openai');
    expect(step1.native.model).toBe('gpt-5');
    expect(step1.pi.providerInstanceId).toBe('inst_anthropic');
    expect(step1.pi.model).toBe('claude-sonnet-4');

    const step2 = normalizeHarnixSettings({ ...step1, defaultKind: 'acp' });
    expect(step2.defaultKind).toBe('acp');
    expect(step2.native.providerInstanceId).toBe('inst_openai');
    expect(step2.native.maxTurns).toBe(12);
    expect(step2.pi.providerInstanceId).toBe('inst_anthropic');
    expect(step2.pi.reasoning).toBe(true);

    const blanked = normalizeHarnixSettings({
      native: { providerInstanceId: '   ', model: '' },
      pi: { providerInstanceId: '', model: '   ' },
    });
    expect('providerInstanceId' in blanked.native).toBe(false);
    expect('model' in blanked.native).toBe(false);
    expect('providerInstanceId' in blanked.pi).toBe(false);
    expect('model' in blanked.pi).toBe(false);
  });

  it('enforces policy permissions and runToolLoop per-turn limits & onDebug', async () => {
    const readonlyHandler = createPermissionHandlerForMode('readonly');
    const signal = new AbortController().signal;
    expect((await readonlyHandler({ requestId: '1', toolName: 'search_docs' }, signal)).outcome).toBe('allow');
    expect((await readonlyHandler({ requestId: '2', toolName: 'write_file' }, signal)).outcome).toBe('deny');

    const customHandler = createPolicyPermissionHandler({
      allowRead: true,
      allowSearch: false,
      allowFetch: false,
      allowWrite: true,
      allowExecute: false,
      readonlyOnly: false,
    });
    expect((await customHandler({ requestId: '3', toolName: 'edit_page' }, signal)).outcome).toBe('allow');

    const debugEvents: HarnessDebugEvent[] = [];
    const executed: string[] = [];
    let turn = 0;
    const result = await runToolLoop({
      harnessId: 'test',
      defaultMaxToolCallsPerTurn: 1,
      request: {
        input: 'run tools',
        temperature: 0.2,
        maxTokens: 512,
        toolChoice: 'required',
        tools: [
          { name: 't1', description: 't1', parameters: {}, execute: () => (executed.push('t1'), { content: 'r1' }) },
          { name: 't2', description: 't2', parameters: {}, execute: () => (executed.push('t2'), { content: 'r2' }) },
        ],
      },
      options: {
        onDebug: (ev) => debugEvents.push(ev),
      },
      invokeTurn: async (ctx) => {
        turn += 1;
        expect(ctx.temperature).toBe(0.2);
        expect(ctx.maxTokens).toBe(512);
        expect(ctx.toolChoice).toBe('required');
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'c1', name: 't1', arguments: {} },
              { id: 'c2', name: 't2', arguments: {} },
            ],
            usage: {},
            truncated: false,
          };
        }
        return { text: 'done', thinking: '', toolCalls: [], usage: {}, truncated: false };
      },
    });

    expect(result.text).toBe('done');
    expect(executed).toEqual(['t1']);
    expect(debugEvents.some((e) => e.phase === 'tool_calls_truncated')).toBe(true);
    expect(debugEvents.some((e) => e.phase === 'tool_result')).toBe(true);
  });

  it('normalizes native reasoningEffort and thinkingBudgetTokens', () => {
    const normalized = normalizeHarnixSettings({
      native: {
        reasoningEffort: 'high',
        thinkingBudgetTokens: 4096,
      },
    });
    expect(normalized.native.reasoningEffort).toBe('high');
    expect(normalized.native.thinkingBudgetTokens).toBe(4096);

    expect(() =>
      normalizeHarnixSettings({ native: { reasoningEffort: 'extreme' } }),
    ).toThrowError(HarnixError);
    expect(() =>
      normalizeHarnixSettings({ native: { thinkingBudgetTokens: -1 } }),
    ).toThrowError(HarnixError);
  });

  it('executes parallelToolCalls concurrently with deterministic ordering and tool.updated events', async () => {
    const events: HarnessEvent[] = [];
    const active: string[] = [];
    let maxConcurrent = 0;
    let turn = 0;

    const result = await runToolLoop({
      harnessId: 'test',
      request: {
        input: 'parallel',
        parallelToolCalls: true,
        tools: [
          {
            name: 'slow',
            description: 'slow',
            parameters: {},
            execute: async (_args, ctx) => {
              active.push('slow');
              maxConcurrent = Math.max(maxConcurrent, active.length);
              await ctx.emitUpdate?.('halfway', { pct: 50 });
              await new Promise((r) => setTimeout(r, 20));
              active.splice(active.indexOf('slow'), 1);
              return { content: 'slow-done' };
            },
          },
          {
            name: 'fast',
            description: 'fast',
            parameters: {},
            execute: async () => {
              active.push('fast');
              maxConcurrent = Math.max(maxConcurrent, active.length);
              await new Promise((r) => setTimeout(r, 5));
              active.splice(active.indexOf('fast'), 1);
              return { content: 'fast-done' };
            },
          },
        ],
      },
      options: { onEvent: (e) => void events.push(e) },
      invokeTurn: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'c1', name: 'slow', arguments: {} },
              { id: 'c2', name: 'fast', arguments: {} },
            ],
            usage: {},
            truncated: false,
          };
        }
        return { text: 'all-done', thinking: '', toolCalls: [], usage: {}, truncated: false };
      },
    });

    expect(result.text).toBe('all-done');
    expect(maxConcurrent).toBe(2);
    const completedIds = events
      .filter((e): e is Extract<HarnessEvent, { type: 'tool.completed' }> => e.type === 'tool.completed')
      .map((e) => e.toolCallId);
    expect(completedIds).toEqual(['c1', 'c2']);
    expect(
      events.some((e) => e.type === 'tool.updated' && e.toolCallId === 'c1' && e.title === 'halfway'),
    ).toBe(true);
  });

  it('forwards attachments through InMemoryHarnessSession', async () => {
    const seenAttachments: unknown[] = [];
    const mockHarness: Harness = {
      capabilities: { id: 'mock', name: 'Mock', version: '0.1.0', supported: ['sessions'] },
      async run(req) {
        seenAttachments.push(req.attachments);
        return {
          runId: 'r_att',
          sessionId: req.sessionId,
          text: 'saw image',
          stopReason: 'completed',
          messages: [],
          usage: { turns: 1 },
        };
      },
      stream(req, opts) {
        return streamFromRun(req, opts, (r) => this.run(r, opts));
      },
    };

    const session = new InMemoryHarnessSession(mockHarness);
    const att = [{ kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AAAA', name: 'a.png' }];
    await session.send('describe', { attachments: att });
    expect(seenAttachments[0]).toEqual(att);
    const firstMsg = session.history()[0];
    expect(firstMsg?.role === 'user' && firstMsg.attachments).toEqual(att);
  });

  it('validates ACP permission mode ask and envOverrides secret rejection', () => {
    const valid = normalizeHarnixSettings({
      acp: {
        agents: {
          claude: {
            id: 'claude',
            name: 'Claude Code',
            enabled: true,
            command: 'claude-agent-acp',
            envOverrides: {
              CLAUDE_MODEL: 'sonnet',
              NODE_ENV: 'production',
            },
            permission: { mode: 'ask', allowRead: true },
          },
        },
      },
    });
    expect(valid.acp.agents['claude']?.permission.mode).toBe('ask');
    expect(valid.acp.agents['claude']?.envOverrides).toEqual({
      CLAUDE_MODEL: 'sonnet',
      NODE_ENV: 'production',
    });

    for (const badKey of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'MY_SECRET', 'DB_PASSWORD', 'AUTH_HEADER']) {
      expect(() =>
        normalizeHarnixSettings({
          acp: {
            agents: {
              a: {
                id: 'a',
                name: 'A',
                command: 'agent',
                envOverrides: { [badKey]: 'harmless' },
              },
            },
          },
        }),
      ).toThrowError(/sensitive environment variable/);
    }

    for (const badVal of [
      'sk-1234567890',
      'ghp_abcdef123456',
      'Bearer secret-jwt',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    ]) {
      expect(() =>
        normalizeHarnixSettings({
          acp: {
            agents: {
              a: {
                id: 'a',
                name: 'A',
                command: 'agent',
                envOverrides: { CUSTOM_FLAG: badVal },
              },
            },
          },
        }),
      ).toThrowError(/credential-like values/);
    }
  });

  it('normalizes and validates pi.reasoningEffort and pi.thinkingBudgetTokens', () => {
    const valid = normalizeHarnixSettings({
      defaultKind: 'pi',
      pi: { reasoningEffort: 'low', thinkingBudgetTokens: 2048 },
    });
    expect(valid.pi.reasoningEffort).toBe('low');
    expect(valid.pi.thinkingBudgetTokens).toBe(2048);

    expect(() =>
      normalizeHarnixSettings({ pi: { reasoningEffort: 'ultra' } }),
    ).toThrowError(/pi\.reasoningEffort/);
  });

  it('aborts runToolLoop immediately during stalled tool execution or permission wait', async () => {
    const ac = new AbortController();
    let turns = 0;
    let toolRuns = 0;
    const startedAt = Date.now();
    await expect(
      runToolLoop({
        harnessId: 'native',
        request: {
          input: 'run slow',
          tools: [
            {
              name: 'slow',
              description: 'slow tool',
              parameters: { type: 'object' },
              execute: async () => {
                toolRuns += 1;
                setTimeout(() => ac.abort(new Error('stopped')), 20);
                await new Promise((r) => setTimeout(r, 5_000));
                return { content: 'late' };
              },
            },
          ],
        },
        options: { signal: ac.signal },
        invokeTurn: async () => {
          turns += 1;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'c1', name: 'slow', arguments: {} },
              { id: 'c2', name: 'slow', arguments: {} },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            truncated: false,
          };
        },
      }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(turns).toBe(1);
    expect(toolRuns).toBe(1);
  });

  it('allows empty input when attachments are present and still rejects empty input without attachments', async () => {
    const att = [{ kind: 'image' as const, mimeType: 'image/png', dataBase64: 'iVBOR', name: 'shot.png' }];
    const result = await runToolLoop({
      harnessId: 'native',
      request: { input: '   ', attachments: att },
      invokeTurn: async () => ({
        text: 'image described',
        thinking: '',
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
        truncated: false,
      }),
    });
    expect(result.text).toBe('image described');
    expect(result.messages[0]).toEqual({
      role: 'user',
      content: '   ',
      attachments: att,
    });

    await expect(
      runToolLoop({
        harnessId: 'native',
        request: { input: '   ' },
        invokeTurn: async () => ({
          text: 'never',
          thinking: '',
          toolCalls: [],
          usage: {},
          truncated: false,
        }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      runToolLoop({
        harnessId: 'native',
        request: { input: '', attachments: [] },
        invokeTurn: async () => ({
          text: 'never',
          thinking: '',
          toolCalls: [],
          usage: {},
          truncated: false,
        }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('defaults ACP promptTimeoutMs to 0 (unlimited) and validates promptTimeoutMs / idleTimeoutAction', () => {
    const normalized = normalizeHarnixSettings({
      acp: {
        agents: {
          a1: { id: 'a1', name: 'A1', enabled: true, command: 'agy', args: ['acp'] },
          a2: {
            id: 'a2',
            name: 'A2',
            enabled: true,
            command: 'agy',
            args: ['acp'],
            promptTimeoutMs: 0,
            idleTimeoutMs: 180_000,
            idleTimeoutAction: 'warn',
          },
          a3: {
            id: 'a3',
            name: 'A3',
            enabled: true,
            command: 'agy',
            args: ['acp'],
            promptTimeoutMs: 7_200_000,
            idleTimeoutAction: 'abort',
          },
        },
      },
    });
    expect(normalized.acp.agents['a1']?.promptTimeoutMs).toBe(0);
    expect(normalized.acp.agents['a2']?.promptTimeoutMs).toBe(0);
    expect(normalized.acp.agents['a2']?.idleTimeoutAction).toBe('warn');
    expect(normalized.acp.agents['a3']?.promptTimeoutMs).toBe(7_200_000);
    expect(normalized.acp.agents['a3']?.idleTimeoutAction).toBe('abort');

    expect(() =>
      normalizeHarnixSettings({
        acp: { agents: { bad: { id: 'bad', name: 'Bad', command: 'agy', promptTimeoutMs: -1 } } },
      }),
    ).toThrowError(HarnixError);
    expect(() =>
      normalizeHarnixSettings({
        acp: { agents: { bad: { id: 'bad', name: 'Bad', command: 'agy', promptTimeoutMs: 1000 } } },
      }),
    ).toThrowError(HarnixError);
    expect(() =>
      normalizeHarnixSettings({
        acp: {
          agents: { bad: { id: 'bad', name: 'Bad', command: 'agy', idleTimeoutAction: 'kill' } },
        },
      }),
    ).toThrowError(HarnixError);
  });
});
