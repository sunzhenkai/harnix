import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { HarnessProcessNodeSummary } from '@harnix/core';

const execFileAsync = promisify(execFile);

/**
 * Minimum CPU tick delta (~20ms on standard 100Hz kernels / centiseconds)
 * required to treat a silent process as actively computing rather than
 * waking up for timer/GC housekeeping.
 */
export const MIN_ACTIVE_CPU_TICKS = 2;

const MAX_BLOCKED_CHILD_CANDIDATES = 8;
const MAX_BLOCKED_CHILDREN_REPORTED = 4;
const MAX_THREADS_WCHAN_SCAN = 64;
const MAX_COMMAND_LEN = 160;

const TTY_READ_WCHAN_NAMES = new Set([
  'n_tty_read',
  'tty_read',
  'wait_woken',
  'read_chan',
  'ldsem_down_read',
]);

export interface AcpProcessSample {
  readonly alive: boolean;
  readonly childProcessCount?: number;
  readonly cpuTicks?: number;
  readonly childCpuTicks?: number;
  readonly stderrBytes: number;
  readonly waitingForInput?: boolean;
  readonly blockedChildren?: readonly HarnessProcessNodeSummary[];
}

export interface ProcessActivityEvaluation {
  readonly alive: boolean;
  readonly childProcessCount?: number;
  readonly cpuTicksDelta?: number;
  readonly childCpuTicksDelta?: number;
  readonly cpuActive: boolean;
  readonly childCpuActive?: boolean;
  readonly stderrActive: boolean;
  readonly waitingForInput: boolean;
  readonly blockedChildren?: readonly HarnessProcessNodeSummary[];
  readonly hasActivity: boolean;
}

export interface DescendantProcessTarget {
  readonly pid: number;
  readonly pgrp: number;
  readonly startTime?: string;
}

interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgrp: number;
  readonly state: string;
  readonly cpuTicks: number;
}

export interface DetailedProcEntry extends ProcEntry {
  readonly comm: string;
  readonly session: number;
  readonly ttyNr: number;
  readonly tpgid: number;
  readonly startTime?: string;
  readonly ttyName?: string;
  readonly command?: string;
}

export function isTtyReadWchan(wchan: string): boolean {
  const clean = wchan.trim();
  if (!clean || clean === '0') return false;
  return TTY_READ_WCHAN_NAMES.has(clean);
}

/**
 * Sanitizes an OS process command line before exposing it to diagnostics, UI, or observer LLMs:
 * collapses NUL/whitespace, strips control chars, redacts common secret flags/env/URL credentials,
 * and clips to a safe bounded length.
 */
export function sanitizeProcessCommand(raw: string, maxLen = MAX_COMMAND_LEN): string {
  // eslint-disable-next-line no-control-regex
  const normalized = raw.replace(/\0+/gu, ' ').replace(/[\x00-\x1f\x7f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!normalized) return '';

  let redacted = normalized
    // Redact flag values like --token xxx, --api-key=xxx, --password xxx, --secret=xxx
    .replace(
      /(--(?:token|api[-_]?key|apikey|password|passwd|secret|auth[-_]?token|access[-_]?token|refresh[-_]?token|bearer)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/giu,
      '$1[REDACTED]',
    )
    // Redact Authorization: Bearer <token>
    .replace(/(Authorization\s*:\s*Bearer\s+)\S+/giu, '$1[REDACTED]')
    // Redact inline env assignments like FOO_TOKEN=bar, API_KEY=bar, SECRET=bar
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH_KEY)=)(?:"[^"]*"|'[^']*'|\S+)/gu,
      '$1[REDACTED]',
    )
    // Redact URL userinfo credentials https://user:pass@host
    .replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/giu, '$1[REDACTED]$2');

  if (redacted.length > maxLen) {
    redacted = `${redacted.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return redacted;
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

export function parseLinuxProcStatDetailed(raw: string): DetailedProcEntry | null {
  const rparen = raw.lastIndexOf(')');
  const lparen = raw.indexOf('(');
  if (lparen < 0 || rparen < lparen) return null;

  const pid = Number.parseInt(raw.slice(0, lparen).trim(), 10);
  if (!Number.isFinite(pid)) return null;

  const comm = raw.slice(lparen + 1, rparen);
  const rest = raw.slice(rparen + 1).trim().split(/\s+/u);
  // After ')': [0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr, [5]=tpgid, ..., [11]=utime, [12]=stime, ..., [19]=starttime
  if (rest.length < 13) return null;

  const state = rest[0] ?? '';
  const ppid = Number.parseInt(rest[1] ?? '', 10);
  const pgrp = Number.parseInt(rest[2] ?? '', 10);
  const session = Number.parseInt(rest[3] ?? '0', 10);
  const ttyNr = Number.parseInt(rest[4] ?? '0', 10);
  const tpgid = Number.parseInt(rest[5] ?? '-1', 10);
  const utime = Number.parseInt(rest[11] ?? '', 10);
  const stime = Number.parseInt(rest[12] ?? '', 10);
  const startTime = rest[19] && /^\d+$/u.test(rest[19]) ? rest[19] : undefined;
  if (!Number.isFinite(ppid) || !Number.isFinite(pgrp)) return null;

  const cpuTicks = (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0);
  return {
    pid,
    ppid,
    pgrp,
    comm,
    session: Number.isFinite(session) ? session : 0,
    ttyNr: Number.isFinite(ttyNr) ? ttyNr : 0,
    tpgid: Number.isFinite(tpgid) ? tpgid : -1,
    state,
    cpuTicks,
    ...(startTime ? { startTime } : {}),
  };
}

export function parseLinuxProcStat(raw: string): ProcEntry | null {
  const detailed = parseLinuxProcStatDetailed(raw);
  if (!detailed) return null;
  return {
    pid: detailed.pid,
    ppid: detailed.ppid,
    pgrp: detailed.pgrp,
    state: detailed.state,
    cpuTicks: detailed.cpuTicks,
  };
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

interface TreeSummary {
  readonly alive: boolean;
  readonly childProcessCount: number;
  readonly cpuTicks: number;
  readonly childCpuTicks: number;
  readonly descendants: readonly DetailedProcEntry[];
  readonly leafDescendants: readonly DetailedProcEntry[];
}

function summarizeProcessTree(
  rootPid: number,
  entries: readonly DetailedProcEntry[],
): TreeSummary {
  const byPid = new Map<number, DetailedProcEntry>();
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
    return {
      alive: false,
      childProcessCount: 0,
      cpuTicks: 0,
      childCpuTicks: 0,
      descendants: [],
      leafDescendants: [],
    };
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
  let childCpuTicks = 0;
  const descendants: DetailedProcEntry[] = [];
  const leafDescendants: DetailedProcEntry[] = [];

  for (const pid of treePids) {
    const entry = byPid.get(pid);
    if (!entry) continue;
    cpuTicks += entry.cpuTicks;
    if (pid !== rootPid) {
      childCpuTicks += entry.cpuTicks;
      descendants.push(entry);
      const kids = (childrenByPpid.get(pid) ?? []).filter((kidPid) => treePids.has(kidPid));
      if (kids.length === 0) {
        leafDescendants.push(entry);
      }
    }
  }

  return {
    alive: true,
    childProcessCount: descendants.length,
    cpuTicks,
    childCpuTicks,
    descendants,
    leafDescendants,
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

async function readLinuxProcessCommand(pid: number, fallbackComm: string): Promise<string> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    const clean = sanitizeProcessCommand(raw);
    if (clean) return clean;
  } catch {
    // Process may have exited or cmdline unreadable
  }
  return sanitizeProcessCommand(fallbackComm) || `pid:${pid}`;
}

async function readLinuxStdinTty(pid: number): Promise<string | undefined> {
  try {
    const target = (await readlink(`/proc/${pid}/fd/0`)).trim();
    if (/^\/dev\/(?:pts\/\d+|tty[^\s/]*)$/u.test(target) && target !== '/dev/null') {
      return target;
    }
  } catch {
    // fd/0 may not be readable or process exited
  }
  return undefined;
}

/**
 * Reads kernel wait channels across all threads of a Linux process (bounded to 64 threads).
 * Crucial for multi-threaded runtimes (Go/Rust/Node) where the main thread parks in
 * `futex_do_wait` while a worker thread blocks in `wait_woken` / `n_tty_read` on PTY stdin.
 */
async function readLinuxProcessWchan(pid: number): Promise<{
  readonly wchan?: string;
  readonly hasTtyReadWait: boolean;
}> {
  let primaryWchan: string | undefined;
  try {
    const mainRaw = (await readFile(`/proc/${pid}/wchan`, 'utf8')).trim();
    if (mainRaw && mainRaw !== '0') {
      primaryWchan = mainRaw;
      if (isTtyReadWchan(mainRaw)) {
        return { wchan: mainRaw, hasTtyReadWait: true };
      }
    }
  } catch {
    // ignore
  }

  try {
    const tids = (await readdir(`/proc/${pid}/task`)).slice(0, MAX_THREADS_WCHAN_SCAN);
    for (const tid of tids) {
      try {
        const w = (await readFile(`/proc/${pid}/task/${tid}/wchan`, 'utf8')).trim();
        if (!w || w === '0') continue;
        if (!primaryWchan) primaryWchan = w;
        if (isTtyReadWchan(w)) {
          return { wchan: w, hasTtyReadWait: true };
        }
      } catch {
        // Thread exited mid-scan
      }
    }
  } catch {
    // ignore
  }

  return {
    ...(primaryWchan ? { wchan: primaryWchan } : {}),
    hasTtyReadWait: false,
  };
}

async function inspectLinuxLeafCandidates(
  leaves: readonly DetailedProcEntry[],
): Promise<readonly HarnessProcessNodeSummary[]> {
  if (leaves.length === 0) return [];
  const candidates = leaves.slice(0, MAX_BLOCKED_CHILD_CANDIDATES);

  const inspected = await Promise.all(
    candidates.map(async (entry): Promise<HarnessProcessNodeSummary> => {
      const [command, stdinTty, wchanInfo] = await Promise.all([
        readLinuxProcessCommand(entry.pid, entry.comm),
        readLinuxStdinTty(entry.pid),
        readLinuxProcessWchan(entry.pid),
      ]);
      const isSleeping = entry.state === 'S' || entry.state === 'I';
      const isForegroundTty =
        Boolean(stdinTty) && (entry.ttyNr !== 0 ? entry.tpgid === entry.pgrp : true);
      const waitingForInput = Boolean(isSleeping && isForegroundTty && wchanInfo.hasTtyReadWait);

      return {
        pid: entry.pid,
        ppid: entry.ppid,
        command,
        state: entry.state,
        ...(wchanInfo.wchan ? { wchan: wchanInfo.wchan } : {}),
        ...(stdinTty ? { stdinTty } : {}),
        ...(waitingForInput ? { waitingForInput: true } : {}),
      };
    }),
  );

  return inspected
    .sort((a, b) => {
      const wa = a.waitingForInput ? 1 : 0;
      const wb = b.waitingForInput ? 1 : 0;
      if (wa !== wb) return wb - wa;
      return b.pid - a.pid;
    })
    .slice(0, MAX_BLOCKED_CHILDREN_REPORTED);
}

async function sampleLinuxProcessTreeFast(rootPid: number): Promise<TreeSummary | null> {
  let rootEntry: DetailedProcEntry | null = null;
  try {
    rootEntry = parseLinuxProcStatDetailed(await readFile(`/proc/${rootPid}/stat`, 'utf8'));
  } catch {
    return {
      alive: false,
      childProcessCount: 0,
      cpuTicks: 0,
      childCpuTicks: 0,
      descendants: [],
      leafDescendants: [],
    };
  }
  if (!rootEntry || rootEntry.state.startsWith('Z')) {
    return {
      alive: false,
      childProcessCount: 0,
      cpuTicks: 0,
      childCpuTicks: 0,
      descendants: [],
      leafDescendants: [],
    };
  }

  const rootKids = await readLinuxTaskChildren(rootPid);
  if (rootKids === null) {
    return null; // Fall back to full /proc scan
  }

  const visited = new Map<number, DetailedProcEntry>([[rootPid, rootEntry]]);
  const childrenByPid = new Map<number, number[]>();
  const queue: number[] = [...rootKids];
  let cpuTicks = rootEntry.cpuTicks;
  let childCpuTicks = 0;

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    try {
      const entry = parseLinuxProcStatDetailed(await readFile(`/proc/${pid}/stat`, 'utf8'));
      if (!entry || entry.state.startsWith('Z')) continue;
      visited.set(pid, entry);
      cpuTicks += entry.cpuTicks;
      childCpuTicks += entry.cpuTicks;

      const kids = await readLinuxTaskChildren(pid);
      if (kids && kids.length > 0) {
        childrenByPid.set(pid, kids);
        for (const kid of kids) {
          if (!visited.has(kid)) queue.push(kid);
        }
      } else {
        childrenByPid.set(pid, []);
      }
    } catch {
      // Child exited mid-walk
    }
  }

  const descendants: DetailedProcEntry[] = [];
  const leafDescendants: DetailedProcEntry[] = [];
  for (const [pid, entry] of visited.entries()) {
    if (pid === rootPid) continue;
    descendants.push(entry);
    const liveKids = (childrenByPid.get(pid) ?? []).filter((kidPid) => visited.has(kidPid));
    if (liveKids.length === 0) {
      leafDescendants.push(entry);
    }
  }

  return {
    alive: true,
    childProcessCount: descendants.length,
    cpuTicks,
    childCpuTicks,
    descendants,
    leafDescendants,
  };
}

async function sampleLinuxProcessTree(
  rootPid: number,
  scanPgrpIfEmpty: boolean,
): Promise<TreeSummary | null> {
  const fast = await sampleLinuxProcessTreeFast(rootPid);
  if (fast && (!fast.alive || fast.childProcessCount > 0 || !scanPgrpIfEmpty)) {
    return fast;
  }

  // Fallback / reparented-pgrp check: scan /proc for detached children still in rootPid's process group.
  try {
    const names = await readdir('/proc');
    const numericPids = names.filter((name) => /^\d+$/u.test(name));
    const entries: DetailedProcEntry[] = [];

    await Promise.all(
      numericPids.map(async (pidStr) => {
        try {
          const raw = await readFile(`/proc/${pidStr}/stat`, 'utf8');
          const parsed = parseLinuxProcStatDetailed(raw);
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

async function sampleDarwinProcessTree(rootPid: number): Promise<TreeSummary | null> {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-o', 'pid=,ppid=,pgid=,stat=,tty=,cputime=,command=', '-ax'],
      { timeout: 2_000 },
    );
    const entries: DetailedProcEntry[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/u.exec(trimmed);
      if (!m) continue;
      const pid = Number.parseInt(m[1] ?? '', 10);
      const ppid = Number.parseInt(m[2] ?? '', 10);
      const pgrp = Number.parseInt(m[3] ?? '', 10);
      const state = m[4] ?? '';
      const tty = m[5] ?? '';
      const cpuTicks = parsePsCpuTimeCentiseconds(m[6] ?? '');
      const command = sanitizeProcessCommand(m[7] ?? '');
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgrp)) continue;
      entries.push({
        pid,
        ppid,
        pgrp,
        comm: command.split(/\s+/u)[0] ?? '',
        session: 0,
        ttyNr: tty && tty !== '?' && tty !== '??' ? 1 : 0,
        tpgid: state.includes('+') ? pgrp : -1,
        state,
        cpuTicks,
        ...(tty && tty !== '?' && tty !== '??' ? { ttyName: tty } : {}),
        ...(command ? { command } : {}),
      });
    }
    return summarizeProcessTree(rootPid, entries);
  } catch {
    return null;
  }
}

function inspectDarwinLeafCandidates(
  leaves: readonly DetailedProcEntry[],
): readonly HarnessProcessNodeSummary[] {
  return leaves
    .slice(0, MAX_BLOCKED_CHILD_CANDIDATES)
    .map((entry): HarnessProcessNodeSummary => {
      const stdinTty = entry.ttyName ? `/dev/${entry.ttyName.replace(/^\/dev\//u, '')}` : undefined;
      const waitingForInput = Boolean(
        stdinTty && entry.state.startsWith('S') && entry.state.includes('+'),
      );
      return {
        pid: entry.pid,
        ppid: entry.ppid,
        command: entry.command || entry.comm || `pid:${entry.pid}`,
        state: entry.state,
        ...(stdinTty ? { stdinTty } : {}),
        ...(waitingForInput ? { waitingForInput: true } : {}),
      };
    })
    .sort((a, b) => {
      const wa = a.waitingForInput ? 1 : 0;
      const wb = b.waitingForInput ? 1 : 0;
      if (wa !== wb) return wb - wa;
      return b.pid - a.pid;
    })
    .slice(0, MAX_BLOCKED_CHILDREN_REPORTED);
}

/**
 * Collects all non-zombie descendant processes of `rootPid` (including children that called
 * `setsid()` to start their own session / process group for a PTY). Used before closing an
 * ACP endpoint so isolated PTY children cannot survive as orphans.
 */
export async function collectDescendantProcessTargets(
  rootPid: number | undefined,
): Promise<readonly DescendantProcessTarget[]> {
  if (rootPid === undefined || !Number.isInteger(rootPid) || rootPid <= 0 || !isPidAlive(rootPid)) {
    return [];
  }

  let tree: TreeSummary | null = null;
  if (process.platform === 'linux') {
    tree = await sampleLinuxProcessTree(rootPid, true);
  } else if (process.platform === 'darwin') {
    tree = await sampleDarwinProcessTree(rootPid);
  }
  if (!tree || !tree.alive) return [];

  return tree.descendants.map((d) => ({
    pid: d.pid,
    pgrp: d.pgrp,
    ...(d.startTime ? { startTime: d.startTime } : {}),
  }));
}

/**
 * Verifies a previously snapshotted descendant process target is still alive AND has not been
 * recycled into a different process by the OS (checked via Linux `/proc/<pid>/stat` starttime).
 */
export async function isProcessTargetAlive(target: DescendantProcessTarget): Promise<boolean> {
  if (!isPidAlive(target.pid)) return false;
  if (process.platform === 'linux') {
    try {
      const parsed = parseLinuxProcStatDetailed(await readFile(`/proc/${target.pid}/stat`, 'utf8'));
      if (!parsed || parsed.state.startsWith('Z')) return false;
      if (target.startTime && parsed.startTime && parsed.startTime !== target.startTime) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

async function getOwnProcessGroup(): Promise<number | undefined> {
  if (process.platform === 'linux') {
    try {
      const self = parseLinuxProcStatDetailed(await readFile(`/proc/${process.pid}/stat`, 'utf8'));
      if (self && self.pgrp > 0) return self.pgrp;
    } catch {
      // ignore
    }
  }
  return undefined;
}

/**
 * Sends `signalName` to `rootPid`'s process group AND to any still-alive descendant processes
 * that live in separate sessions / process groups (e.g. PTY shells spawned with `setsid()`).
 */
export async function terminateProcessTree(
  rootPid: number | undefined,
  descendants: readonly DescendantProcessTarget[],
  signalName: NodeJS.Signals,
): Promise<void> {
  const ownPid = process.pid;
  const ownPgid = await getOwnProcessGroup();

  // Signal descendant process groups first (deepest / distinct PGIDs) while guarding against own PGID
  const signalledPgrps = new Set<number>();
  for (const target of descendants) {
    if (target.pid === ownPid) continue;
    if (!(await isProcessTargetAlive(target))) continue;

    if (
      process.platform !== 'win32' &&
      target.pgrp > 1 &&
      target.pgrp !== rootPid &&
      target.pgrp !== ownPid &&
      target.pgrp !== ownPgid &&
      !signalledPgrps.has(target.pgrp)
    ) {
      signalledPgrps.add(target.pgrp);
      try {
        process.kill(-target.pgrp, signalName);
      } catch {
        // ignore ESRCH/EPERM
      }
    }

    try {
      process.kill(target.pid, signalName);
    } catch {
      // ignore ESRCH/EPERM
    }
  }

  if (rootPid !== undefined && rootPid > 1 && rootPid !== ownPid) {
    if (process.platform !== 'win32' && rootPid !== ownPgid) {
      try {
        process.kill(-rootPid, signalName);
      } catch {
        // Fall back to direct root kill
      }
    }
    try {
      process.kill(rootPid, signalName);
    } catch {
      // ignore
    }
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
        if (!tree.alive) {
          return { alive: false, childProcessCount: 0, cpuTicks: 0, childCpuTicks: 0, stderrBytes };
        }
        const blockedChildren =
          !probeOptions?.baseline && tree.leafDescendants.length > 0
            ? await inspectLinuxLeafCandidates(tree.leafDescendants)
            : undefined;
        const waitingForInput = blockedChildren?.some((c) => c.waitingForInput) ?? false;
        return {
          alive: true,
          childProcessCount: tree.childProcessCount,
          cpuTicks: tree.cpuTicks,
          childCpuTicks: tree.childCpuTicks,
          stderrBytes,
          ...(waitingForInput ? { waitingForInput: true } : {}),
          ...(blockedChildren && blockedChildren.length > 0 ? { blockedChildren } : {}),
        };
      }
    } else if (process.platform === 'darwin') {
      const tree = await sampleDarwinProcessTree(pid);
      if (tree) {
        if (!tree.alive) {
          return { alive: false, childProcessCount: 0, cpuTicks: 0, childCpuTicks: 0, stderrBytes };
        }
        const blockedChildren =
          !probeOptions?.baseline && tree.leafDescendants.length > 0
            ? inspectDarwinLeafCandidates(tree.leafDescendants)
            : undefined;
        const waitingForInput = blockedChildren?.some((c) => c.waitingForInput) ?? false;
        return {
          alive: true,
          childProcessCount: tree.childProcessCount,
          cpuTicks: tree.cpuTicks,
          childCpuTicks: tree.childCpuTicks,
          stderrBytes,
          ...(waitingForInput ? { waitingForInput: true } : {}),
          ...(blockedChildren && blockedChildren.length > 0 ? { blockedChildren } : {}),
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
    return {
      alive: true,
      cpuActive: false,
      stderrActive: false,
      waitingForInput: false,
      hasActivity: false,
    };
  }
  if (!curr.alive) {
    return {
      alive: false,
      ...(curr.childProcessCount !== undefined ? { childProcessCount: curr.childProcessCount } : {}),
      cpuActive: false,
      stderrActive: false,
      waitingForInput: false,
      hasActivity: false,
    };
  }

  const cpuTicksDelta =
    prev?.cpuTicks !== undefined && curr.cpuTicks !== undefined
      ? Math.max(0, curr.cpuTicks - prev.cpuTicks)
      : undefined;
  const childCpuTicksDelta =
    prev?.childCpuTicks !== undefined && curr.childCpuTicks !== undefined
      ? Math.max(0, curr.childCpuTicks - prev.childCpuTicks)
      : undefined;
  const cpuActive = cpuTicksDelta !== undefined && cpuTicksDelta >= minCpuTicks;
  const childCpuActive =
    childCpuTicksDelta !== undefined ? childCpuTicksDelta >= minCpuTicks : undefined;
  const stderrActive = prev !== undefined && curr.stderrBytes > prev.stderrBytes;
  const hasChildren = (curr.childProcessCount ?? 0) > 0;
  const childIdle = childCpuActive !== undefined ? !childCpuActive : !cpuActive;
  const waitingForInput = Boolean(curr.waitingForInput && !stderrActive && childIdle);

  return {
    alive: true,
    ...(curr.childProcessCount !== undefined ? { childProcessCount: curr.childProcessCount } : {}),
    ...(cpuTicksDelta !== undefined ? { cpuTicksDelta } : {}),
    ...(childCpuTicksDelta !== undefined ? { childCpuTicksDelta } : {}),
    cpuActive,
    ...(childCpuActive !== undefined ? { childCpuActive } : {}),
    stderrActive,
    waitingForInput,
    ...(curr.blockedChildren && curr.blockedChildren.length > 0
      ? { blockedChildren: curr.blockedChildren }
      : {}),
    hasActivity: waitingForInput ? false : hasChildren || cpuActive || stderrActive,
  };
}
