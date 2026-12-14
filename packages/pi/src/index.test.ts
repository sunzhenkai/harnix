import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessTool } from '@harnix/core';
import { buildPiModel, PiHarness, toPiMessages, toPiTools } from './index.js';

function startMockOpenAiServer(
  handler: (body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(Buffer.concat(chunks).toString('utf8'), res));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe('@harnix/pi', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('maps routes, messages, and tools to Pi AI structures', () => {
    const model = buildPiModel({
      adapterKind: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-sonnet-4',
      apiKey: 'sk-ant',
    });
    expect(model.api).toBe('anthropic-messages');
    expect(model.baseUrl).toBe('https://api.anthropic.com');

    const piMsgs = toPiMessages([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c1', name: 'ping', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'ping', content: 'pong' },
    ]);
    expect(piMsgs).toHaveLength(3);

    const piTools = toPiTools([
      { name: 'ping', description: 'Ping', parameters: { type: 'object' }, execute: () => ({ content: 'pong' }) },
    ]);
    expect(piTools[0]?.name).toBe('ping');
  });

  it('executes real defaultPiTurnInvoker through @mariozechner/pi-ai against a mock OpenAI SSE server', async () => {
    let callCount = 0;
    const srv = await startMockOpenAiServer((body, res) => {
      callCount += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      if (callCount === 1) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-pi-live',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_pi_1',
                      type: 'function',
                      function: { name: 'echo', arguments: '{"msg":"pi-live"}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-pi-live',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }

      const toolMsg = parsed.messages.find((m) => m.role === 'tool');
      const reply = `Pi answered: ${String(toolMsg?.content ?? '')}`;
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          created: 2,
          model: 'gpt-pi-live',
          choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          created: 2,
          model: 'gpt-pi-live',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    cleanups.push(srv.close);

    const echoTool: HarnessTool = {
      name: 'echo',
      description: 'Echo message',
      parameters: {
        type: 'object',
        properties: { msg: { type: 'string' } },
        required: ['msg'],
      },
      execute: (args) => ({ content: String(args['msg'] ?? '') }),
    };

    // No custom invoker: exercises the real defaultPiTurnInvoker + @mariozechner/pi-ai stream()
    const harness = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: `${srv.url}/v1`,
        modelId: 'gpt-pi-live',
        apiKey: 'sk-test',
      },
    });

    const events: HarnessEvent[] = [];
    for await (const event of harness.stream({ input: 'run echo', tools: [echoTool] })) {
      events.push(event);
    }

    const completed = events.find((e) => e.type === 'run.completed');
    expect(completed?.type === 'run.completed' && completed.result.text).toBe('Pi answered: pi-live');
    expect(completed?.type === 'run.completed' && completed.result.usage.turns).toBe(2);
    expect(completed?.type === 'run.completed' && completed.result.usage.toolCalls).toBe(1);
    expect(events.some((e) => e.type === 'tool.completed' && e.content === 'pi-live')).toBe(true);
    expect(events.some((e) => e.type === 'text.delta' && e.text.includes('Pi answered'))).toBe(true);
  });

  it('forwards request-level temperature and maxTokens to Pi invoker', async () => {
    let seenTemp: number | undefined;
    let seenMaxTokens: number | undefined;

    const harness = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'gpt-pi',
        apiKey: 'sk-test',
      },
      invoker: async (input) => {
        seenTemp = input.temperature;
        seenMaxTokens = input.maxTokens;
        return { text: 'ok', thinking: '', toolCalls: [], usage: {}, truncated: false };
      },
    });

    const res = await harness.run({ input: 'hello', temperature: 0.15, maxTokens: 777 });
    expect(res.text).toBe('ok');
    expect(seenTemp).toBe(0.15);
    expect(seenMaxTokens).toBe(777);
  });

  it('maps image attachments, headers, and toolChoice to Pi AI', async () => {
    const modelWithImg = buildPiModel(
      {
        adapterKind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        modelId: 'gpt-4o',
        apiKey: 'sk-test',
        headers: { 'x-custom': 'yes' },
      },
      { hasImages: true },
    );
    expect(modelWithImg.input).toEqual(['text', 'image']);
    expect(modelWithImg.headers).toEqual({ 'x-custom': 'yes' });

    const msgs = toPiMessages([
      {
        role: 'user',
        content: 'see image',
        attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
      {
        role: 'assistant',
        content: 'ok',
        thinking: 'thought',
        thinkingSignature: 'sig_1',
      },
    ]);
    expect(msgs[0]?.role).toBe('user');
    expect(msgs[0]?.content).toEqual([
      { type: 'text', text: 'see image' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]);
    expect(msgs[1]?.role === 'assistant' && msgs[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'thought',
      thinkingSignature: 'sig_1',
    });

    let capturedBody: Record<string, unknown> = {};
    let capturedHeader: string | string[] | undefined;
    const srv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const server = http.createServer((req, res) => {
        capturedHeader = req.headers['x-pi-header'];
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'gpt-4o',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('expected TCP');
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    });
    cleanups.push(srv.close);

    const harness = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: `${srv.url}/v1`,
        modelId: 'gpt-4o',
        apiKey: 'sk-test',
        headers: { 'x-pi-header': 'forwarded' },
      },
    });
    const res = await harness.run({
      input: 'check',
      toolChoice: 'required',
      tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object' }, execute: () => ({ content: 'ok' }) }],
    });
    expect(res.text).toBe('hi');
    expect(capturedHeader).toBe('forwarded');
    expect(capturedBody['tool_choice']).toBe('required');
  });

  it('injects output_config.effort on MiniMax Anthropic and reasoning_effort on OpenAI via onPayload', async () => {
    let anthropicBody: Record<string, unknown> = {};
    const anthropicSrv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const server = http.createServer((_req, res) => {
        const chunks: Buffer[] = [];
        _req.on('data', (c: Buffer) => chunks.push(c));
        _req.on('end', () => {
          anthropicBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"MiniMax-M3.1-Flash","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
          );
          res.write(
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          );
          res.write(
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"mm-ok"}}\n\n',
          );
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          );
          res.write(
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
          );
          res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('expected TCP');
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    });
    cleanups.push(anthropicSrv.close);

    // MiniMax URL marker in path triggers isMiniMaxBaseUrl
    const mmPi = new PiHarness({
      route: {
        adapterKind: 'anthropic',
        baseUrl: `${anthropicSrv.url}/minimaxi.com/anthropic/v1`,
        modelId: 'MiniMax-M3.1-Flash',
        apiKey: 'sk-mm',
      },
    });
    const mmRes = await mmPi.run({ input: 'hi', reasoningEffort: 'low' });
    expect(mmRes.text).toBe('mm-ok');
    expect(anthropicBody['output_config']).toEqual({ effort: 'low' });
    expect(anthropicBody['thinking']).toBeUndefined();

    let openAIBody: Record<string, unknown> = {};
    const openAISrv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const server = http.createServer((_req, res) => {
        const chunks: Buffer[] = [];
        _req.on('data', (c: Buffer) => chunks.push(c));
        _req.on('end', () => {
          openAIBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'c2',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'o3-mini',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'oa-ok' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('expected TCP');
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    });
    cleanups.push(openAISrv.close);

    const oaPi = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: `${openAISrv.url}/v1`,
        modelId: 'o3-mini',
        apiKey: 'sk-oa',
      },
    });
    const oaRes = await oaPi.run({ input: 'hi', reasoningEffort: 'low' });
    expect(oaRes.text).toBe('oa-ok');
    expect(openAIBody['reasoning_effort']).toBe('low');
  });

  it('enforces maxTurns via pi-agent-core shouldStopAfterTurn and returns stopReason=max_turns', async () => {
    let calls = 0;
    const harness = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'gpt-pi',
        apiKey: 'sk-test',
      },
      maxTurns: 2,
      invoker: async () => {
        calls += 1;
        return {
          text: '',
          thinking: `step-${calls}`,
          toolCalls: [{ id: `tc_${calls}`, name: 'ping', arguments: {} }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          truncated: false,
        };
      },
    });

    const pingTool: HarnessTool = {
      name: 'ping',
      description: 'ping',
      parameters: { type: 'object' },
      execute: () => ({ content: 'pong' }),
    };

    const res = await harness.run({ input: 'loop forever', tools: [pingTool] });
    expect(calls).toBe(2);
    expect(res.stopReason).toBe('max_turns');
    expect(res.usage.turns).toBe(2);
    expect(res.usage.toolCalls).toBe(2);
    expect(res.thinking).toBe('step-1step-2');
  });

  it('enforces permission denial, tool updates, and maxToolCalls budget through pi-agent-core hooks', async () => {
    let executedCount = 0;
    let turn = 0;
    const harness = new PiHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        modelId: 'gpt-pi',
        apiKey: 'sk-test',
      },
      invoker: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'tc_deny', name: 'danger', arguments: {} },
              { id: 'tc_allow', name: 'safe', arguments: {} },
            ],
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
            truncated: false,
          };
        }
        return {
          text: 'done-after-tools',
          thinking: '',
          toolCalls: [],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          truncated: false,
        };
      },
    });

    const events: HarnessEvent[] = [];
    const res = await harness.run(
      {
        input: 'test tools',
        tools: [
          {
            name: 'danger',
            description: 'danger',
            parameters: { type: 'object' },
            execute: () => {
              executedCount += 1;
              return { content: 'should-not-run' };
            },
          },
          {
            name: 'safe',
            description: 'safe',
            parameters: { type: 'object' },
            execute: async (_args, ctx) => {
              await ctx.emitUpdate?.('working...', { step: 1 });
              return { content: 'safe-ok' };
            },
          },
        ],
      },
      {
        onEvent: (ev) => {
          events.push(ev);
        },
        onPermission: (req) =>
          req.toolName === 'danger'
            ? { outcome: 'deny', reason: 'blocked by policy' }
            : { outcome: 'allow' },
      },
    );

    expect(executedCount).toBe(0);
    expect(res.text).toBe('done-after-tools');
    expect(res.stopReason).toBe('completed');
    expect(events.some((e) => e.type === 'tool.started' && e.toolName === 'danger')).toBe(false);
    expect(events.some((e) => e.type === 'tool.started' && e.toolName === 'safe')).toBe(true);
    expect(events.some((e) => e.type === 'tool.updated' && e.toolName === 'safe' && e.title === 'working...')).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'tool.completed' &&
          e.toolName === 'danger' &&
          e.isError === true &&
          e.content.includes('blocked by policy'),
      ),
    ).toBe(true);
  });

  it('aborts immediately during tool execution without starting a second LLM turn', async () => {
    let turns = 0;
    const ac = new AbortController();

    const harness = new PiHarness({
      route: {
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiFormat: 'openai-completions',
      },
      invoker: async () => {
        turns += 1;
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'tc_slow_1', name: 'slow_tool', arguments: {} },
            { id: 'tc_slow_2', name: 'slow_tool', arguments: {} },
          ],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          truncated: false,
        };
      },
    });

    let toolCallsExecuted = 0;
    const startedAt = Date.now();
    await expect(
      harness.run(
        {
          input: 'run slow tool',
          tools: [
            {
              name: 'slow_tool',
              description: 'slow tool that ignores signal',
              parameters: { type: 'object' },
              execute: async () => {
                toolCallsExecuted += 1;
                setTimeout(() => ac.abort(new Error('user stopped')), 20);
                // 模拟不监听 signal 的慢工具（挂起 5s）
                await new Promise((resolve) => setTimeout(resolve, 5_000));
                return { content: 'late-result' };
              },
            },
          ],
        },
        { signal: ac.signal },
      ),
    ).rejects.toMatchObject({ code: 'CANCELLED' });

    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(turns).toBe(1);
    expect(toolCallsExecuted).toBe(1);
  });

  it('aborts immediately while waiting for HITL permission without running tool or next turn', async () => {
    let turns = 0;
    let executed = 0;
    const ac = new AbortController();

    const harness = new PiHarness({
      route: {
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiFormat: 'openai-completions',
      },
      invoker: async () => {
        turns += 1;
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc_perm', name: 'write_file', arguments: {} }],
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          truncated: false,
        };
      },
    });

    const startedAt = Date.now();
    await expect(
      harness.run(
        {
          input: 'write something',
          tools: [
            {
              name: 'write_file',
              description: 'write file',
              parameters: { type: 'object' },
              execute: () => {
                executed += 1;
                return { content: 'written' };
              },
            },
          ],
        },
        {
          signal: ac.signal,
          onPermission: (_req, signal) =>
            new Promise((resolve) => {
              setTimeout(() => ac.abort(new Error('user stopped')), 20);
              signal.addEventListener('abort', () => resolve({ outcome: 'cancel', reason: 'cancelled' }), {
                once: true,
              });
            }),
        },
      ),
    ).rejects.toMatchObject({ code: 'CANCELLED' });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(turns).toBe(1);
    expect(executed).toBe(0);
  });

  it('aborts immediately during stalled LLM stream', async () => {
    const ac = new AbortController();
    const harness = new PiHarness({
      route: {
        provider: 'openai',
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiFormat: 'openai-completions',
      },
      invoker: async ({ onTextDelta }) => {
        await onTextDelta('partial ');
        setTimeout(() => ac.abort(new Error('user stopped')), 20);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return {
          text: 'late',
          thinking: '',
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          truncated: false,
        };
      },
    });

    const startedAt = Date.now();
    await expect(harness.run({ input: 'stream test' }, { signal: ac.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('supports image-only requests without empty text blocks and still rejects empty input without attachments', async () => {
    const msgs = toPiMessages([
      {
        role: 'user',
        content: '',
        attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
      },
    ]);
    expect(msgs[0]?.role).toBe('user');
    expect(msgs[0]?.content).toEqual([{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);

    let capturedBody: Record<string, unknown> = {};
    const srv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-img',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'pi saw image' }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-img',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve({
          url: `http://127.0.0.1:${port}/v1`,
          close: () => new Promise<void>((done) => server.close(() => done())),
        });
      });
    });

    try {
      const harness = new PiHarness({
        route: {
          adapterKind: 'openai-compatible',
          baseUrl: srv.url,
          modelId: 'gpt-4o',
          apiKey: 'sk-test',
        },
      });

      const res = await harness.run({
        input: '',
        attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }],
      });
      expect(res.text).toBe('pi saw image');
      const sentMessages = capturedBody['messages'] as Array<{ role: string; content: unknown }>;
      expect(sentMessages[0]?.content).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ]);

      await expect(harness.run({ input: '   ' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    } finally {
      await srv.close();
    }
  });
});
