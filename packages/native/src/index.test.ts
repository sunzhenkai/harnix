import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessTool } from '@harnix/core';
import { NativeHarness } from './index.js';

function startServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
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

describe('@harnix/native', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('streams OpenAI-compatible responses and executes multi-turn tool calls', async () => {
    let callCount = 0;
    const srv = await startServer((_req, body, res) => {
      callCount += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      if (callCount === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'need calc' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_1', function: { name: 'add', arguments: '{"a":2,' } }],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b":3}' } }] } }],
          })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }

      const toolReply = parsed.messages.find((m) => m.role === 'tool')?.content;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Answer is ${toolReply}` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    cleanups.push(srv.close);

    const addTool: HarnessTool = {
      name: 'add',
      description: 'Add two numbers',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      execute: (args) => ({ content: String(Number(args['a']) + Number(args['b'])) }),
    };

    const harness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: `${srv.url}/v1`,
        apiKey: 'test-key',
        model: 'gpt-test',
      },
    });

    const events: HarnessEvent[] = [];
    const result = await harness.run(
      { input: '2+3?', tools: [addTool] },
      { onEvent: (e) => void events.push(e) },
    );

    expect(result.text).toBe('Answer is 5');
    expect(result.thinking).toBe('need calc');
    expect(result.usage.turns).toBe(2);
    expect(result.usage.toolCalls).toBe(1);
    expect(result.usage.totalTokens).toBe(41);
    expect(events.some((e) => e.type === 'tool.completed' && e.content === '5')).toBe(true);
  });

  it('supports Anthropic SSE streaming and permission denial', async () => {
    let turn = 0;
    const srv = await startServer((_req, _body, res) => {
      turn += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (turn === 1) {
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'danger' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":1}' } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } })}\n\n`);
        res.end();
        return;
      }
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Stopped safely.' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}\n\n`);
      res.end();
    });
    cleanups.push(srv.close);

    let executed = false;
    const dangerTool: HarnessTool = {
      name: 'danger',
      description: 'Dangerous op',
      parameters: { type: 'object' },
      execute: () => {
        executed = true;
        return { content: 'boom' };
      },
    };

    const harness = new NativeHarness({
      provider: {
        kind: 'anthropic',
        baseUrl: srv.url,
        apiKey: 'anth-key',
        model: 'claude-test',
      },
    });

    const events: HarnessEvent[] = [];
    for await (const event of harness.stream(
      { input: 'do danger', tools: [dangerTool] },
      { onPermission: () => ({ outcome: 'deny', reason: 'blocked by policy' }) },
    )) {
      events.push(event);
    }

    expect(executed).toBe(false);
    const completed = events.find((e) => e.type === 'run.completed');
    expect(completed?.type === 'run.completed' && completed.result.text).toBe('Stopped safely.');
    expect(
      events.some((e) => e.type === 'tool.completed' && e.isError === true && e.content === 'blocked by policy'),
    ).toBe(true);
  });

  it('omits Authorization when apiKey is empty and retries without tool_choice on HTTP 400', async () => {
    const authHeaders: Array<string | undefined> = [];
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const srv = await startServer((req, body, res) => {
      attempt += 1;
      authHeaders.push(req.headers['authorization']);
      const parsed = JSON.parse(body) as Record<string, unknown>;
      bodies.push(parsed);

      if (attempt === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tool_choice not supported' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ollama ok' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    cleanups.push(srv.close);

    const harness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: `${srv.url}/v1`,
        apiKey: '',
        model: 'llama3',
      },
    });

    const result = await harness.run({
      input: 'hi',
      temperature: 0.3,
      maxTokens: 256,
      toolChoice: 'required',
      tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object' }, execute: () => ({ content: 'ok' }) }],
    });

    expect(result.text).toBe('ollama ok');
    expect(authHeaders).toEqual([undefined, undefined]);
    expect(bodies[0]?.['tool_choice']).toBe('required');
    expect(bodies[1]?.['tool_choice']).toBeUndefined();
    expect(bodies[1]?.['temperature']).toBe(0.3);
    expect(bodies[1]?.['max_tokens']).toBe(256);
  });

  it('supports OpenAI multimodal attachments, reasoningEffort, and delta.reasoning', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const sseBody = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'step 1' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'looks good' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const harness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'o3-mini',
        fetchFn: mockFetch,
      },
    });

    const result = await harness.run({
      input: 'what is this?',
      reasoningEffort: 'high',
      attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'iVBOR' }],
    });

    expect(result.text).toBe('looks good');
    expect(result.thinking).toBe('step 1');
    expect(bodies[0]?.['reasoning_effort']).toBe('high');
    const messages = bodies[0]?.['messages'] as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } },
    ]);
  });

  it('supports Anthropic thinking budget, signature_delta replay, and image blocks', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let turn = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      turn += 1;
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (turn === 1) {
        const sse = [
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_123' } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'echo' } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"x":1}' } })}\n\n`,
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const harness = new NativeHarness({
      provider: {
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant',
        model: 'claude-sonnet-4',
        fetchFn: mockFetch,
      },
    });

    const result = await harness.run({
      input: 'analyze image',
      thinkingBudgetTokens: 2048,
      attachments: [{ kind: 'image', mimeType: 'image/jpeg', dataBase64: '/9j/' }],
      tools: [{ name: 'echo', description: 'echo', parameters: {}, execute: () => ({ content: 'ok' }) }],
    });

    expect(result.text).toBe('done');
    expect(bodies[0]?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 2048 });
    const firstUser = (bodies[0]?.['messages'] as Array<{ role: string; content: unknown }>)[0];
    expect(firstUser?.content).toEqual([
      { type: 'text', text: 'analyze image' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } },
    ]);
    const secondTurnMsgs = bodies[1]?.['messages'] as Array<{ role: string; content: unknown[] }>;
    expect(secondTurnMsgs[1]?.content[0]).toEqual({
      type: 'thinking',
      thinking: 'hmm',
      signature: 'sig_123',
    });
  });

  it('retries transient HTTP 429/503 with Retry-After and backoff, and aborts on AbortSignal', async () => {
    const delays: number[] = [];
    let attempts = 0;

    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } });
      }
      if (attempts === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'recovered' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const harness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-test',
        fetchFn: mockFetch,
        retryBaseDelayMs: 100,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      },
    });

    const result = await harness.run({ input: 'retry me' });
    expect(result.text).toBe('recovered');
    expect(attempts).toBe(3);
    expect(delays).toEqual([2000, 200]);

    const ac = new AbortController();
    const abortHarness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-test',
        fetchFn: async () => {
          ac.abort();
          return new Response('rate limited', { status: 429 });
        },
        retryBaseDelayMs: 100,
      },
    });
    await expect(abortHarness.run({ input: 'abort' }, { signal: ac.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
  });

  it('sends output_config.effort for MiniMax Anthropic without thinking:disabled and retries 529/500', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let attempts = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      attempts += 1;
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (attempts === 1) {
        return new Response('overloaded', { status: 529 });
      }
      if (attempts === 2) {
        return new Response('internal error', { status: 500 });
      }
      const sse = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const minimaxHarness = new NativeHarness({
      provider: {
        kind: 'anthropic',
        baseUrl: 'https://api.minimaxi.com/anthropic/v1',
        apiKey: 'sk-mm',
        model: 'MiniMax-M3.1-Flash',
        fetchFn: mockFetch,
        retryBaseDelayMs: 1,
        sleepFn: async () => undefined,
      },
    });

    const result = await minimaxHarness.run({
      input: 'plan',
      reasoningEffort: 'low',
      temperature: 0.1,
    });
    expect(result.text).toBe('ok');
    expect(attempts).toBe(3);
    expect(bodies[0]?.['output_config']).toEqual({ effort: 'low' });
    expect(bodies[0]?.['thinking']).toBeUndefined();
    expect(bodies[0]?.['temperature']).toBe(0.1);
  });

  it('sends adaptive thinking and output_config.effort for Claude 4.6 models and omits temperature', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      const sse = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude-ok' } })}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const claudeHarness = new NativeHarness({
      provider: {
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant',
        model: 'claude-opus-4-6',
        fetchFn: mockFetch,
      },
    });
    const result = await claudeHarness.run({
      input: 'think',
      reasoningEffort: 'medium',
      temperature: 0.2,
    });
    expect(result.text).toBe('claude-ok');
    expect(bodies[0]?.['thinking']).toEqual({ type: 'adaptive' });
    expect(bodies[0]?.['output_config']).toEqual({ effort: 'medium' });
    expect(bodies[0]?.['temperature']).toBeUndefined();
  });

  it('supports image-only requests without empty text blocks for OpenAI and Anthropic', async () => {
    const openaiBodies: Array<Record<string, unknown>> = [];
    const openaiHarness = new NativeHarness({
      provider: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-4o',
        fetchFn: async (_url, init) => {
          openaiBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'cat photo' } }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      },
    });

    const openaiRes = await openaiHarness.run({
      input: '',
      attachments: [{ kind: 'image', mimeType: 'image/png', dataBase64: 'iVBOR' }],
    });
    expect(openaiRes.text).toBe('cat photo');
    const openaiMsgs = openaiBodies[0]?.['messages'] as Array<{ role: string; content: unknown }>;
    expect(openaiMsgs[0]?.content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } },
    ]);

    await expect(openaiHarness.run({ input: '  ' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const anthropicBodies: Array<Record<string, unknown>> = [];
    const anthropicHarness = new NativeHarness({
      provider: {
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant',
        model: 'claude-sonnet-4',
        fetchFn: async (_url, init) => {
          anthropicBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          const sse = [
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude saw image' } })}\n\n`,
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
          ].join('');
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      },
    });

    const anthropicRes = await anthropicHarness.run({
      input: '',
      attachments: [{ kind: 'image', mimeType: 'image/jpeg', dataBase64: '/9j/' }],
    });
    expect(anthropicRes.text).toBe('claude saw image');
    const anthropicMsgs = anthropicBodies[0]?.['messages'] as Array<{ role: string; content: unknown }>;
    expect(anthropicMsgs[0]?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' } },
    ]);
  });
});
