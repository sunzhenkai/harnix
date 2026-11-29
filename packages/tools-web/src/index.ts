import {
  combineSignals,
  HarnixError,
  throwIfAborted,
  type HarnessTool,
} from '@harnix/core';

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SEARCH_QUERY_CHARS = 128;
const MAX_FETCH_URL_CHARS = 8192;

export interface WebSearchResultItem {
  readonly rerank_score?: number;
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
  readonly summary?: string;
  readonly content?: string;
}

export interface WebSearchRequest {
  readonly query: string;
  readonly count?: number;
  readonly ori_question?: string;
  readonly localization?: string;
  readonly need_content?: boolean;
}

export interface WebSearchResponse {
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
}

export interface WebFetchRequest {
  readonly url: string;
}

export interface WebFetchResult {
  readonly title: string;
  readonly url: string;
  readonly content: string;
}

export interface DeepSeekWebToolsConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly onResults?: (
    event:
      | { readonly tool: 'web_search'; readonly query: string; readonly results: readonly WebSearchResultItem[] }
      | { readonly tool: 'web_fetch'; readonly result: WebFetchResult },
  ) => void | Promise<void>;
}

export interface DeepSeekProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message: string;
  readonly statusCode?: number;
}

function normalizeToolsBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? DEFAULT_DEEPSEEK_BASE_URL).trim();
  const trimmed = (raw || DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/u, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

function validateSearchParams(params: WebSearchRequest): {
  query: string;
  count: number;
  ori_question?: string;
  localization?: string;
  need_content: boolean;
} {
  if (typeof params.query !== 'string' || !params.query.trim() || params.query.length > MAX_SEARCH_QUERY_CHARS) {
    throw new HarnixError(
      'INVALID_REQUEST',
      `web_search query must be a non-empty string between 1 and ${MAX_SEARCH_QUERY_CHARS} characters`,
    );
  }

  const count = params.count ?? 10;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 50) {
    throw new HarnixError('INVALID_REQUEST', 'web_search count must be an integer between 1 and 50');
  }

  return {
    query: params.query.trim(),
    count,
    ...(typeof params.ori_question === 'string' && params.ori_question.trim()
      ? { ori_question: params.ori_question.trim() }
      : {}),
    ...(typeof params.localization === 'string' && params.localization.trim()
      ? { localization: params.localization.trim() }
      : {}),
    need_content: params.need_content ?? false,
  };
}

function validateFetchUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new HarnixError('INVALID_REQUEST', 'web_fetch url must be a non-empty string');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_FETCH_URL_CHARS) {
    throw new HarnixError('INVALID_REQUEST', `web_fetch url exceeds ${MAX_FETCH_URL_CHARS} characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HarnixError('INVALID_REQUEST', 'web_fetch url must be a valid http or https URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HarnixError('INVALID_REQUEST', 'web_fetch url must use http: or https: protocol');
  }
  if (!parsed.hostname) {
    throw new HarnixError('INVALID_REQUEST', 'web_fetch url must include a host');
  }
  if (parsed.username || parsed.password) {
    throw new HarnixError('INVALID_REQUEST', 'web_fetch url must not contain embedded credentials');
  }

  return parsed.toString();
}

function mapHttpError(status: number, bodyText: string): HarnixError {
  if (status === 402) {
    return new HarnixError(
      'PROVIDER_ERROR',
      `DeepSeek Tools API insufficient balance (HTTP 402)${bodyText ? `: ${bodyText}` : ''}`,
      { retryable: false, details: { status } },
    );
  }
  const retryable = status === 408 || status === 429 || status >= 500;
  return new HarnixError(
    'PROVIDER_ERROR',
    `DeepSeek Tools API request failed with HTTP ${status}${bodyText ? `: ${bodyText}` : ''}`,
    { retryable, details: { status } },
  );
}

function parseSearchResults(payload: unknown): WebSearchResultItem[] {
  if (!payload || typeof payload !== 'object') return [];
  const raw = (payload as Record<string, unknown>)['results'];
  if (!Array.isArray(raw)) return [];

  const items: WebSearchResultItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const title = typeof obj['title'] === 'string' ? obj['title'] : '';
    const url = typeof obj['url'] === 'string' ? obj['url'] : '';
    if (!url && !title) continue;
    items.push({
      ...(typeof obj['rerank_score'] === 'number' ? { rerank_score: obj['rerank_score'] } : {}),
      title: title || url,
      url,
      ...(typeof obj['snippet'] === 'string' ? { snippet: obj['snippet'] } : {}),
      ...(typeof obj['summary'] === 'string' ? { summary: obj['summary'] } : {}),
      ...(typeof obj['content'] === 'string' ? { content: obj['content'] } : {}),
    });
  }
  return items;
}

function parseFetchResult(payload: unknown, fallbackUrl: string): WebFetchResult {
  const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  return {
    title: typeof obj['title'] === 'string' ? obj['title'] : '',
    url: typeof obj['url'] === 'string' && obj['url'] ? obj['url'] : fallbackUrl,
    content: typeof obj['content'] === 'string' ? obj['content'] : '',
  };
}

function formatSearchOutput(query: string, results: readonly WebSearchResultItem[]): string {
  if (results.length === 0) {
    return `No web search results found for "${query}".`;
  }
  const lines: string[] = [`Web search results for "${query}" (${results.length}):`];
  results.forEach((item, index) => {
    lines.push(`\n[${index + 1}] ${item.title}`);
    if (item.url) lines.push(`URL: ${item.url}`);
    if (item.rerank_score !== undefined) lines.push(`Score: ${item.rerank_score}`);
    const excerpt = item.content ?? item.summary ?? item.snippet;
    if (excerpt) lines.push(excerpt);
  });
  return lines.join('\n');
}

function formatFetchOutput(result: WebFetchResult): string {
  const header: string[] = [];
  if (result.title) header.push(`Title: ${result.title}`);
  header.push(`URL: ${result.url}`);
  return `${header.join('\n')}\n\n${result.content}`;
}

/**
 * Client for DeepSeek's standalone `/v1/tools/search` and `/v1/tools/fetch` endpoints.
 */
export class DeepSeekWebClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(config: DeepSeekWebToolsConfig) {
    this.apiKey = config.apiKey.trim();
    this.baseUrl = normalizeToolsBaseUrl(config.baseUrl);
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  async search(params: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResponse> {
    const validated = validateSearchParams(params);
    const payload = await this.postJson('/v1/tools/search', validated, signal);
    return {
      query: validated.query,
      results: parseSearchResults(payload),
    };
  }

  async fetch(params: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const url = validateFetchUrl(params.url);
    const payload = await this.postJson('/v1/tools/fetch', { url }, signal);
    return parseFetchResult(payload, url);
  }

  private async postJson(
    endpoint: string,
    body: Record<string, unknown>,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.apiKey) {
      throw new HarnixError('INVALID_REQUEST', 'DeepSeek Tools API key is required');
    }
    throwIfAborted(callerSignal);

    const { signal, cleanup } = combineSignals(callerSignal, this.timeoutMs);
    try {
      const response = await this.fetchFn(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw mapHttpError(response.status, errorText);
      }

      return (await response.json()) as unknown;
    } catch (error) {
      if (callerSignal?.aborted) {
        throwIfAborted(callerSignal);
      }
      if (error instanceof HarnixError) {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new HarnixError('CANCELLED', error.message || 'DeepSeek Tools request cancelled', {
          cause: error,
        });
      }
      throw new HarnixError(
        'PROVIDER_ERROR',
        error instanceof Error ? error.message : String(error),
        { retryable: true, cause: error },
      );
    } finally {
      cleanup();
    }
  }
}

/**
 * Creates `web_search` and `web_fetch` HarnessTool adapters backed by DeepSeek Tools API.
 */
export function createDeepSeekWebTools(config: DeepSeekWebToolsConfig): HarnessTool[] {
  const client = new DeepSeekWebClient(config);

  const webSearchTool: HarnessTool = {
    name: 'web_search',
    description:
      'Search the web using DeepSeek Tools API and return ranked results with titles, URLs, snippets, and optional page content.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (1 to 128 characters, non-empty).',
        },
        count: {
          type: 'integer',
          description: 'Number of results to return (1 to 50, default 10).',
          minimum: 1,
          maximum: 50,
        },
        ori_question: {
          type: 'string',
          description: 'Optional original user question to improve result reranking.',
        },
        localization: {
          type: 'string',
          description: 'Optional localization/region hint.',
        },
        need_content: {
          type: 'boolean',
          description: 'Whether to include extracted page content in search results (default false).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const response = await client.search(
        {
          query: args['query'] as string,
          ...(args['count'] !== undefined ? { count: args['count'] as number } : {}),
          ...(args['ori_question'] !== undefined ? { ori_question: args['ori_question'] as string } : {}),
          ...(args['localization'] !== undefined ? { localization: args['localization'] as string } : {}),
          ...(args['need_content'] !== undefined ? { need_content: args['need_content'] as boolean } : {}),
        },
        context.signal,
      );
      await config.onResults?.({
        tool: 'web_search',
        query: response.query,
        results: response.results,
      });
      return {
        content: formatSearchOutput(response.query, response.results),
        metadata: {
          query: response.query,
          results: response.results,
        },
      };
    },
  };

  const webFetchTool: HarnessTool = {
    name: 'web_fetch',
    description: 'Fetch and extract clean text/Markdown content from an HTTP/HTTPS URL via DeepSeek Tools API.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Public HTTP or HTTPS URL to fetch (max 8192 characters).',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    async execute(args, context) {
      const result = await client.fetch({ url: args['url'] as string }, context.signal);
      await config.onResults?.({
        tool: 'web_fetch',
        result,
      });
      return {
        content: formatFetchOutput(result),
        metadata: {
          title: result.title,
          url: result.url,
        },
      };
    },
  };

  return [webSearchTool, webFetchTool];
}

/**
 * Probes connectivity and credentials for the DeepSeek Tools API.
 */
export async function probeDeepSeekTools(
  config: DeepSeekWebToolsConfig,
  signal?: AbortSignal,
): Promise<DeepSeekProbeResult> {
  if (!config.apiKey.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: 'DeepSeek API key is required',
    };
  }

  const startedAt = Date.now();
  const client = new DeepSeekWebClient(config);
  try {
    await client.search({ query: 'ping', count: 1, need_content: false }, signal);
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      message: 'DeepSeek Tools API is reachable',
      statusCode: 200,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const statusCode =
      error instanceof HarnixError && typeof error.details?.['status'] === 'number'
        ? error.details['status']
        : undefined;
    return {
      ok: false,
      latencyMs,
      message: error instanceof Error ? error.message : String(error),
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
}
