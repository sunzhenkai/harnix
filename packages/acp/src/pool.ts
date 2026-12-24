import type { AcpAgentEntry } from '@harnix/core';
import {
  listAcpAgentModels,
  probeAcpAgent,
  type AcpAgentSpawnConfig,
  type AcpListModelsResult,
  type AcpProbeResult,
  type AcpSessionModelsState,
} from './client.js';
import { AcpHarness, type AcpHarnessOptions } from './harness.js';

export interface AcpPoolEntryOverrides {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly mcpServers?: readonly unknown[];
  readonly maxConcurrentSessions?: number;
  readonly clientInfo?: AcpAgentSpawnConfig['clientInfo'];
  readonly endpointFactory?: AcpHarnessOptions['endpointFactory'];
}

export interface AcpPoolSessionInfo {
  readonly agentId: string;
  readonly sessionId: string;
  readonly remoteSessionId?: string;
}

interface PooledHarness {
  readonly key: string;
  readonly agentId: string;
  readonly harness: AcpHarness;
}

function computeConfigFingerprint(
  agent: AcpAgentEntry,
  overrides: AcpPoolEntryOverrides = {},
): string {
  return JSON.stringify({
    id: agent.id,
    command: agent.command,
    args: agent.args,
    envPassthrough: agent.envPassthrough,
    envOverrides: agent.envOverrides ?? null,
    cwdPolicy: agent.cwdPolicy,
    initTimeoutMs: agent.initTimeoutMs,
    promptTimeoutMs: agent.promptTimeoutMs,
    idleTimeoutMs: agent.idleTimeoutMs,
    idleTimeoutAction: agent.idleTimeoutAction ?? 'abort',
    cwd: overrides.cwd ?? null,
    env: overrides.env ?? null,
    mcpServers: overrides.mcpServers ?? null,
    maxConcurrentSessions: overrides.maxConcurrentSessions ?? null,
  });
}

/**
 * Manages pooled AcpHarness instances keyed by agentId and configuration fingerprint.
 */
export class AcpAgentPool {
  private readonly pool = new Map<string, PooledHarness>();

  getOrCreate(agent: AcpAgentEntry, overrides: AcpPoolEntryOverrides = {}): AcpHarness {
    const fingerprint = computeConfigFingerprint(agent, overrides);
    const key = `${agent.id}::${fingerprint}`;
    const existing = this.pool.get(key);
    if (existing) {
      return existing.harness;
    }

    const harness = new AcpHarness({
      maxConcurrentSessions: overrides.maxConcurrentSessions,
      endpointFactory: overrides.endpointFactory,
      agent: {
        command: agent.command,
        args: agent.args,
        envPassthrough: agent.envPassthrough,
        ...(agent.envOverrides ? { envOverrides: agent.envOverrides } : {}),
        ...(overrides.cwd !== undefined ? { cwd: overrides.cwd } : {}),
        ...(overrides.env ? { env: overrides.env } : {}),
        ...(overrides.mcpServers !== undefined ? { mcpServers: overrides.mcpServers } : {}),
        initTimeoutMs: agent.initTimeoutMs,
        promptTimeoutMs: agent.promptTimeoutMs,
        idleTimeoutMs: agent.idleTimeoutMs,
        ...(agent.idleTimeoutAction !== undefined
          ? { idleTimeoutAction: agent.idleTimeoutAction }
          : {}),
        ...(overrides.clientInfo ? { clientInfo: overrides.clientInfo } : {}),
      },
    });

    this.pool.set(key, { key, agentId: agent.id, harness });
    return harness;
  }

  hasSessionCapacity(agentId: string, sessionId?: string): boolean {
    const entries = [...this.pool.values()].filter((e) => e.agentId === agentId);
    if (entries.length === 0) return true;
    return entries.some((e) => e.harness.hasSessionCapacity(sessionId));
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.all(
      [...this.pool.values()].map((entry) => entry.harness.closeSession(sessionId).catch(() => {})),
    );
  }

  async closeAgent(agentId: string): Promise<void> {
    const targets = [...this.pool.entries()].filter(([, entry]) => entry.agentId === agentId);
    for (const [key] of targets) {
      this.pool.delete(key);
    }
    await Promise.all(targets.map(([, entry]) => entry.harness.close().catch(() => {})));
  }

  async closeAll(): Promise<void> {
    const entries = [...this.pool.values()];
    this.pool.clear();
    await Promise.all(entries.map((entry) => entry.harness.close().catch(() => {})));
  }

  listActiveSessions(): readonly AcpPoolSessionInfo[] {
    const sessions: AcpPoolSessionInfo[] = [];
    for (const entry of this.pool.values()) {
      for (const sessionId of entry.harness.listSessionIds()) {
        sessions.push({
          agentId: entry.agentId,
          sessionId,
          remoteSessionId: entry.harness.getRemoteSessionId(sessionId),
        });
      }
    }
    return sessions;
  }

  async probe(
    agent: AcpAgentEntry,
    options: { readonly cwd?: string; readonly signal?: AbortSignal } = {},
  ): Promise<AcpProbeResult> {
    return probeAcpAgent(
      {
        command: agent.command,
        args: agent.args,
        envPassthrough: agent.envPassthrough,
        ...(agent.envOverrides ? { envOverrides: agent.envOverrides } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        initTimeoutMs: agent.initTimeoutMs,
        idleTimeoutMs: agent.idleTimeoutMs,
      },
      options.signal,
    );
  }

  getCachedModels(agentId: string): AcpSessionModelsState | undefined {
    for (const entry of this.pool.values()) {
      if (entry.agentId !== agentId) continue;
      const models = entry.harness.getCachedModels();
      if (models) return models;
    }
    return undefined;
  }

  async setSessionModel(
    sessionId: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<AcpSessionModelsState | null> {
    for (const entry of this.pool.values()) {
      const updated = await entry.harness.setSessionModel(sessionId, modelId, signal);
      if (updated) return updated;
    }
    return null;
  }

  async listModels(
    agent: AcpAgentEntry,
    options: {
      readonly cwd?: string;
      readonly env?: Record<string, string>;
      readonly signal?: AbortSignal;
      readonly forceRefresh?: boolean;
    } = {},
  ): Promise<AcpListModelsResult> {
    if (!options.forceRefresh) {
      const cached = this.getCachedModels(agent.id);
      if (cached && cached.availableModels.length > 0) {
        return { ok: true, models: cached };
      }
    }
    return listAcpAgentModels(
      {
        command: agent.command,
        args: agent.args,
        envPassthrough: agent.envPassthrough,
        ...(agent.envOverrides ? { envOverrides: agent.envOverrides } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        initTimeoutMs: agent.initTimeoutMs,
        idleTimeoutMs: agent.idleTimeoutMs,
      },
      options.signal,
    );
  }
}

export function createAcpAgentPool(): AcpAgentPool {
  return new AcpAgentPool();
}
