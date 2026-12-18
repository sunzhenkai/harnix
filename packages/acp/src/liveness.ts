import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Minimum CPU tick delta (~20ms on standard 100Hz kernels / centiseconds)
 * required to treat a silent process as actively computing rather than
 * waking up for timer/GC housekeeping.
 */
export const MIN_ACTIVE_CPU_TICKS = 2;

export interface AcpProcessSample {
  readonly alive: boolean;
  readonly childProcessCount?: number;
  readonly cpuTicks?: number;
  readonly stderrBytes: number;
}

export interface ProcessActivityEvaluation {
  readonly alive: boolean;
  readonly childProcessCount?: number;
  readonly cpuTicksDelta?: number;
  readonly cpuActive: boolean;
  readonly stderrActive: boolean;
  readonly hasActivity: boolean;
}

interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgrp: number;
  readonly state: string;
  readonly cpuTicks: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function parseLinuxProcStat(raw: string): ProcEntry | null {
  const rparen = raw.lastIndexOf(')');
  const lparen = raw.indexOf('(');
  if (lparen < 0 || rparen < lparen) return null;

  const pid = Number.parseInt(raw.slice(0, lparen).trim(), 10);
  if (!Number.isFinite(pid)) return null;

  const rest = raw.slice(rparen + 1).trim().split(/\s+/u);
  // After ')': [0]=state, [1]=ppid, [2]=pgrp, ..., [11]=utime, [12]=stime
  if (rest.length < 13) return null;

  const state = rest[0] ?? '';
  const ppid = Number.parseInt(rest[1] ?? '', 10);
  const pgrp = Number.parseInt(rest[2] ?? '', 10);
  const utime = Number.parseInt(rest[11] ?? '', 10);
  const stime = Number.parseInt(rest[12] ?? '', 10);
  if (!Number.isFinite(ppid) || !Number.isFinite(pgrp)) return null;

  const cpuTicks = (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0);
  return { pid, ppid, pgrp, state, cpuTicks };
}

/**
 * Parses BSD/POSIX ps cputime strings (e.g. "0:01.23", "01:02:03", "1-02:03:04")
 * into centiseconds (100Hz ticks) for uniform comparison with Linux /proc stat ticks.
 */
export function parsePsCpuTimeCentiseconds(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;

  let days = 0;
  let clock = trimmed;
  const dashIdx = clock.indexOf('-');
  if (dashIdx >= 0) {
    days = Number.parseInt(clock.slice(0, dashIdx), 10) || 0;
    clock = clock.slice(dashIdx + 1);
  }

  const parts = clock.split(':');
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 3) {
    hours = Number.parseInt(parts[0] ?? '0', 10) || 0;
    minutes = Number.parseInt(parts[1] ?? '0', 10) || 0;
    seconds = Number.parseFloat(parts[2] ?? '0') || 0;
  } else if (parts.length === 2) {
    minutes = Number.parseInt(parts[0] ?? '0', 10) || 0;
    seconds = Number.parseFloat(parts[1] ?? '0') || 0;
  } else {
    seconds = Number.parseFloat(parts[0] ?? '0') || 0;
  }

  const totalSeconds = days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
  return Math.round(totalSeconds * 100);
}

function summarizeProcessTree(
  rootPid: number,
  entries: readonly ProcEntry[],
): { readonly alive: boolean; readonly childProcessCount: number; readonly cpuTicks: number } {
  const byPid = new Map<number, ProcEntry>();
  const childrenByPpid = new Map<number, number[]>();

  for (const entry of entries) {
    byPid.set(entry.pid, entry);
    let list = childrenByPpid.get(entry.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(entry.ppid, list);
    }
    list.push(entry.pid);
  }

  const root = byPid.get(rootPid);
  if (!root || root.state.startsWith('Z')) {
    return { alive: false, childProcessCount: 0, cpuTicks: 0 };
  }

  // Include both descendants (even if they changed pgrp) and same-pgrp processes
  // (even if reparented to PID 1 while staying inside our detached process group).
  const treePids = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];

  for (const entry of entries) {
    if (entry.pid !== rootPid && entry.pgrp === rootPid && !entry.state.startsWith('Z')) {
      if (!treePids.has(entry.pid)) {
        treePids.add(entry.pid);
        queue.push(entry.pid);
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = childrenByPpid.get(current);
    if (!kids) continue;
    for (const kid of kids) {
      if (treePids.has(kid)) continue;
      const kidEntry = byPid.get(kid);
      if (!kidEntry || kidEntry.state.startsWith('Z')) continue;
      treePids.add(kid);
      queue.push(kid);
    }
  }

  let cpuTicks = 0;
  for (const pid of treePids) {
    cpuTicks += byPid.get(pid)?.cpuTicks ?? 0;
  }

  return {
    alive: true,
    childProcessCount: Math.max(0, treePids.size - 1),
    cpuTicks,
  };
}

async function readLinuxTaskChildren(pid: number): Promise<number[] | null> {
  try {
    const taskDirs = await readdir(`/proc/${pid}/task`);
    const children: number[] = [];
    let readableAny = false;
    await Promise.all(
      taskDirs.map(async (tid) => {
        try {
          const raw = await readFile(`/proc/${pid}/task/${tid}/children`, 'utf8');
          readableAny = true;
          for (const token of raw.trim().split(/\s+/u)) {
            if (!token) continue;
            const childPid = Number.parseInt(token, 10);
            if (Number.isFinite(childPid) && childPid > 0) {
              children.push(childPid);
            }
          }
        } catch {
          // Thread may have exited or kernel may lack CONFIG_PROC_CHILDREN
        }
      }),
    );
    return readableAny ? children : null;
  } catch {
    return null;
  }
}

async function sampleLinuxProcessTreeFast(
  rootPid: number,
): Promise<{ readonly alive: boolean; readonly childProcessCount: number; readonly cpuTicks: number } | null> {
  let rootEntry: ProcEntry | null = null;
  try {
    rootEntry = parseLinuxProcStat(await readFile(`/proc/${rootPid}/stat`, 'utf8'));
  } catch {
    return { alive: false, childProcessCount: 0, cpuTicks: 0 };
  }
  if (!rootEntry || rootEntry.state.startsWith('Z')) {
    return { alive: false, childProcessCount: 0, cpuTicks: 0 };
  }

  const rootKids = await readLinuxTaskChildren(rootPid);
  if (rootKids === null) {
    return null; // Fall back to full /proc scan
  }

  const visited = new Set<number>([rootPid]);
  const queue: number[] = [...rootKids];
  let cpuTicks = rootEntry.cpuTicks;

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    try {
      const entry = parseLinuxProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (!entry || entry.state.startsWith('Z')) continue;
      visited.add(pid);
      cpuTicks += entry.cpuTicks;
      const kids = await readLinuxTaskChildren(pid);
      if (kids) {
        for (const kid of kids) {
          if (!visited.has(kid)) queue.push(kid);
        }
      }
    } catch {
      // Child exited mid-walk
    }
  }

  return {
    alive: true,
    childProcessCount: Math.max(0, visited.size - 1),
    cpuTicks,
  };
}

async function sampleLinuxProcessTree(
  rootPid: number,
  scanPgrpIfEmpty: boolean,
): Promise<{ readonly alive: boolean; readonly childProcessCount: number; readonly cpuTicks: number } | null> {
  const fast = await sampleLinuxProcessTreeFast(rootPid);
  if (fast && (!fast.alive || fast.childProcessCount > 0 || !scanPgrpIfEmpty)) {
    return fast;
  }

  // Fallback / reparented-pgrp check: scan /proc for detached children still in rootPid's process group.
  try {
    const names = await readdir('/proc');
    const numericPids = names.filter((name) => /^\d+$/u.test(name));
    const entries: ProcEntry[] = [];

    await Promise.all(
      numericPids.map(async (pidStr) => {
        try {
          const raw = await readFile(`/proc/${pidStr}/stat`, 'utf8');
          const parsed = parseLinuxProcStat(raw);
          if (parsed) entries.push(parsed);
        } catch {
          // Process may have exited between readdir and readFile
        }
      }),
    );

    return summarizeProcessTree(rootPid, entries);
  } catch {
    return fast;
  }
}

async function sampleDarwinProcessTree(
  rootPid: number,
): Promise<{ readonly alive: boolean; readonly childProcessCount: number; readonly cpuTicks: number } | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,ppid=,pgid=,stat=,cputime=', '-ax'], {
      timeout: 2_000,
    });
    const entries: ProcEntry[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/u);
      if (parts.length < 5) continue;
      const pid = Number.parseInt(parts[0] ?? '', 10);
      const ppid = Number.parseInt(parts[1] ?? '', 10);
      const pgrp = Number.parseInt(parts[2] ?? '', 10);
      const state = parts[3] ?? '';
      const cpuTicks = parsePsCpuTimeCentiseconds(parts[4] ?? '');
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgrp)) continue;
      entries.push({ pid, ppid, pgrp, state, cpuTicks });
    }
    return summarizeProcessTree(rootPid, entries);
  } catch {
    return null;
  }
}

export function createProcessLivenessProbe(
  pid: number | undefined,
  options: {
    readonly isAlive: () => boolean;
    readonly getStderrBytes: () => number;
  },
): (probeOptions?: { readonly baseline?: boolean }) => Promise<AcpProcessSample> {
  return async (probeOptions?: { readonly baseline?: boolean }): Promise<AcpProcessSample> => {
    const stderrBytes = options.getStderrBytes();
    if (!options.isAlive() || pid === undefined || !isPidAlive(pid)) {
      return { alive: false, stderrBytes };
    }

    if (process.platform === 'linux') {
      const tree = await sampleLinuxProcessTree(pid, !probeOptions?.baseline);
      if (tree) {
        return {
          alive: tree.alive,
          childProcessCount: tree.childProcessCount,
          cpuTicks: tree.cpuTicks,
          stderrBytes,
        };
      }
    } else if (process.platform === 'darwin') {
      const tree = await sampleDarwinProcessTree(pid);
      if (tree) {
        return {
          alive: tree.alive,
          childProcessCount: tree.childProcessCount,
          cpuTicks: tree.cpuTicks,
          stderrBytes,
        };
      }
    }

    return { alive: true, stderrBytes };
  };
}

export function evaluateProcessActivity(
  prev: AcpProcessSample | undefined,
  curr: AcpProcessSample | undefined,
  minCpuTicks = MIN_ACTIVE_CPU_TICKS,
): ProcessActivityEvaluation {
  if (!curr) {
    return { alive: true, cpuActive: false, stderrActive: false, hasActivity: false };
  }
  if (!curr.alive) {
    return {
      alive: false,
      ...(curr.childProcessCount !== undefined ? { childProcessCount: curr.childProcessCount } : {}),
      cpuActive: false,
      stderrActive: false,
      hasActivity: false,
    };
  }

  const cpuTicksDelta =
    prev?.cpuTicks !== undefined && curr.cpuTicks !== undefined
      ? Math.max(0, curr.cpuTicks - prev.cpuTicks)
      : undefined;
  const cpuActive = cpuTicksDelta !== undefined && cpuTicksDelta >= minCpuTicks;
  const stderrActive = prev !== undefined && curr.stderrBytes > prev.stderrBytes;
  const hasChildren = (curr.childProcessCount ?? 0) > 0;

  return {
    alive: true,
    ...(curr.childProcessCount !== undefined ? { childProcessCount: curr.childProcessCount } : {}),
    ...(cpuTicksDelta !== undefined ? { cpuTicksDelta } : {}),
    cpuActive,
    stderrActive,
    hasActivity: hasChildren || cpuActive || stderrActive,
  };
}
