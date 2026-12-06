// Pause, resume and kill a session's processes, and tell the human.
//
// Safety rules:
// - Only signal processes owned by the current user.
// - Never signal ourselves, pid 1, or a running agent-fuse hook.
// - Remember every stopped process (pid + start time) on disk before anything else,
//   so `agent-fuse resume` works even if this process dies right after.
// - Before continuing or killing a remembered pid, check it is still the same process.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { descendants, progName, sameProcess } from '../core/tree.ts';
import type { ProcInfo, Session } from '../core/types.ts';
import { logEvent, pausedList, paths, registry, resumeMarker, type PausedProc } from '../state/store.ts';

export type Signal = 'SIGSTOP' | 'SIGCONT' | 'SIGKILL' | 'SIGTERM';
export type SignalFn = (pid: number, sig: Signal) => void;
export type ProcLister = () => Promise<ProcInfo[]>;

const defaultSignal: SignalFn = (pid, sig) => {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
};

/** Pids of agent-fuse hooks that are running right now (they register themselves). */
export function runningHookPids(): Set<number> {
  try {
    return new Set(fs.readdirSync(paths.hooksRunning()).map(Number).filter(n => Number.isInteger(n) && n > 0));
  } catch {
    return new Set();
  }
}

/** agent-fuse's own probes, started by this process; pausing one would freeze the watcher. */
const OWN_HELPERS = new Set(['fuse-probe', 'ps']);

function signalable(p: ProcInfo, protect: Set<number>): boolean {
  if (p.pid <= 1 || p.pid === process.pid || protect.has(p.pid)) return false;
  if (p.ppid === process.pid && OWN_HELPERS.has(progName(p.comm))) return false;
  const uid = process.getuid?.();
  if (uid !== undefined && p.uid !== undefined && p.uid !== uid) return false;
  return true;
}

/**
 * The processes a pause or kill acts on: the agent's descendants, plus the root in run mode.
 * Empty unless the session's root is a real, still-running process that matches the start
 * time recorded at registration: pid 0 or 1 would otherwise mean "every process".
 */
export function sessionTargets(s: Session, procs: ProcInfo[], protect: Set<number>): ProcInfo[] {
  if (!Number.isInteger(s.pid) || s.pid <= 1) return [];
  const root = procs.find(p => p.pid === s.pid);
  if (!root || !sameProcess(root, s.pidStart)) return [];
  const out = descendants(procs, s.pid);
  if (s.mode === 'run') out.unshift(root);
  return out.filter(p => signalable(p, protect));
}

export interface ControlOptions {
  listProcs: ProcLister;
  signal?: SignalFn;
  protect?: Set<number>;
}

/** Stop every target process of the given sessions. Re-scans to catch forks that raced the stop. */
export async function pauseSessions(sessions: Session[], rule: string, opts: ControlOptions): Promise<PausedProc[]> {
  const signal = opts.signal ?? defaultSignal;
  const stopped = new Map<number, PausedProc>();
  for (let round = 0; round < 3; round++) {
    const protect = new Set([...(opts.protect ?? []), ...runningHookPids()]);
    const procs = await opts.listProcs();
    const batch: PausedProc[] = [];
    for (const s of sessions) {
      for (const p of sessionTargets(s, procs, protect)) {
        if (stopped.has(p.pid)) continue;
        batch.push({ pid: p.pid, start: p.start, comm: p.comm, session: s.id, rule, at: Date.now() });
      }
    }
    if (batch.length === 0) break;
    pausedList.add(batch); // remember first, then stop
    for (const item of batch) {
      signal(item.pid, 'SIGSTOP');
      stopped.set(item.pid, item);
    }
  }
  return [...stopped.values()];
}

/** Continue the remembered processes of one session (or all), and clear its trip. */
export async function resumeSessions(ids: string[] | 'all', opts: ControlOptions): Promise<PausedProc[]> {
  const signal = opts.signal ?? defaultSignal;
  const match = (p: PausedProc) => ids === 'all' || ids.includes(p.session);
  const procs = await opts.listProcs();
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const entries = pausedList.removeWhere(match);
  const resumed: PausedProc[] = [];
  for (const e of entries) {
    if (!sameProcess(byPid.get(e.pid), e.start)) continue; // exited, or the pid was reused
    signal(e.pid, 'SIGCONT');
    resumed.push(e);
  }
  const sessionIds = ids === 'all' ? registry.list().map(s => s.id) : ids;
  for (const id of sessionIds) registry.clearTrip(id);
  resumeMarker.touch();
  logEvent({ type: 'resume', sessions: sessionIds, processes: resumed.length });
  return resumed;
}

/** Kill a session's work (its descendants; in run mode the command too). */
export async function killSessions(sessions: Session[], opts: ControlOptions): Promise<number[]> {
  const signal = opts.signal ?? defaultSignal;
  const protect = new Set([...(opts.protect ?? []), ...runningHookPids()]);
  const procs = await opts.listProcs();
  const killed: number[] = [];
  for (const s of sessions) {
    for (const p of sessionTargets(s, procs, protect)) {
      signal(p.pid, 'SIGKILL');
      killed.push(p.pid);
    }
  }
  const ids = sessions.map(s => s.id);
  pausedList.removeWhere(p => ids.includes(p.session));
  for (const id of ids) registry.clearTrip(id);
  resumeMarker.touch();
  logEvent({ type: 'kill', sessions: ids, processes: killed.length });
  return killed;
}

function appleScriptString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Desktop notification. Fire-and-forget; never throws. Set AGENT_FUSE_NO_NOTIFY=1 to silence. */
export function notify(title: string, message: string): void {
  if (process.env.AGENT_FUSE_NO_NOTIFY === '1') return;
  try {
    let child;
    if (process.platform === 'darwin') {
      // A notification banner only; this never opens a window.
      const script = `display notification ${appleScriptString(message)} with title ${appleScriptString(title)} sound name "Basso"`;
      child = spawn('osascript', ['-e', script], { stdio: 'ignore', detached: true });
    } else if (process.platform === 'linux') {
      child = spawn('notify-send', ['--urgency=critical', title, message], { stdio: 'ignore', detached: true });
    }
    child?.on('error', () => {});
    child?.unref();
  } catch {
    // ignore
  }
}
