import { describe, expect, it } from 'vitest';
import { HarnixError } from '@harnix/core';
import {
  createDeepSeekWebTools,
  DeepSeekWebClient,
  probeDeepSeekTools,
} from './index.js';

describe('@harnix/tools-web', () => {
  it('validates search and fetch inputs strictly', async () => {
    const client = new DeepSeekWebClient({
      apiKey: 'sk-ds',
      fetchFn: async () => new Response('{}', { status: 200 }),
    });

    await expect(client.search({ query: '   ' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client.search({ query: 'a'.repeat(129) })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client.search({ query: 'ok', count: 0 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client.search({ query: 'ok', count: 51 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(client.fetch({ url: 'ftp://example.com' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(client.fetch({ url: 'https://user:pass@example.com' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(client.fetch({ url: `https://example.com/${'a'.repeat(8200)}` })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  it('calls DeepSeek search and fetch endpoints, formats results, and notifies onResults', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const callbackEvents: unknown[] = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (String(url).endsWith('/v1/tools/search')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                rerank_score: 0.95,
                title: 'Harnix Docs',
                url: 'https://example.com/harnix',
                snippet: 'Unified agent harness',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          title: 'Harnix Page',
          url: 'https://example.com/harnix',
          content: '# Harnix\nDetails here.',
        }),
        { status: 200 },
      );
    };

    const tools = createDeepSeekWebTools({
      apiKey: 'sk-ds',
      baseUrl: 'https://api.deepseek.com/v1',
      fetchFn: mockFetch,
      onResults: (ev) => {
        callbackEvents.push(ev);
      },
    });

    const searchTool = tools.find((t) => t.name === 'web_search')!;
    const fetchTool = tools.find((t) => t.name === 'web_fetch')!;

    const searchRes = await searchTool.execute(
      { query: 'harnix', count: 5, need_content: false },
      { runId: 'r1', signal: new AbortController().signal },
    );
    expect(searchRes.content).toContain('Harnix Docs');
    expect(searchRes.content).toContain('https://example.com/harnix');
    expect(calls[0]?.url).toBe('https://api.deepseek.com/v1/tools/search');
    expect(calls[0]?.body).toEqual({ query: 'harnix', count: 5, need_content: false });

    const fetchRes = await fetchTool.execute(
      { url: 'https://example.com/harnix' },
      { runId: 'r1', signal: new AbortController().signal },
    );
    expect(fetchRes.content).toContain('Title: Harnix Page');
    expect(fetchRes.content).toContain('# Harnix');
    expect(calls[1]?.url).toBe('https://api.deepseek.com/v1/tools/fetch');
    expect(callbackEvents).toHaveLength(2);
  });

  it('maps 402, 429/5xx, and AbortSignal errors properly', async () => {
    const client402 = new DeepSeekWebClient({
      apiKey: 'sk-ds',
      fetchFn: async () => new Response('no balance', { status: 402 }),
    });
    await expect(client402.search({ query: 'test' })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HarnixError &&
        err.code === 'PROVIDER_ERROR' &&
        err.retryable === false &&
        err.message.toLowerCase().includes('insufficient balance'),
    );

    const client503 = new DeepSeekWebClient({
      apiKey: 'sk-ds',
      fetchFn: async () => new Response('busy', { status: 503 }),
    });
    await expect(client503.fetch({ url: 'https://example.com' })).rejects.toSatisfy(
      (err: unknown) => err instanceof HarnixError && err.code === 'PROVIDER_ERROR' && err.retryable === true,
    );

    const ac = new AbortController();
    ac.abort(new Error('user stopped'));
    await expect(client503.search({ query: 'test' }, ac.signal)).rejects.toSatisfy(
      (err: unknown) => err instanceof HarnixError && err.code === 'CANCELLED',
    );
  });

  it('probes DeepSeek Tools API status', async () => {
    const missingKey = await probeDeepSeekTools({ apiKey: '  ' });
    expect(missingKey.ok).toBe(false);

    const okProbe = await probeDeepSeekTools({
      apiKey: 'sk-ds',
      fetchFn: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
    });
    expect(okProbe.ok).toBe(true);
    expect(okProbe.statusCode).toBe(200);

    const balanceProbe = await probeDeepSeekTools({
      apiKey: 'sk-ds',
      fetchFn: async () => new Response('insufficient', { status: 402 }),
    });
    expect(balanceProbe.ok).toBe(false);
    expect(balanceProbe.statusCode).toBe(402);
  });
});
