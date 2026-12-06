// Process-tree helpers shared by the recorder, the actions and the hook adapters.

import path from 'node:path';
import type { ProcInfo } from './types.ts';

export function childrenMap(procs: ProcInfo[]): Map<number, ProcInfo[]> {
  const map = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    if (p.pid === p.ppid) continue;
    let list = map.get(p.ppid);
    if (!list) map.set(p.ppid, (list = []));
    list.push(p);
  }
  return map;
}

/** Every process below `root` (not including `root`), breadth first. */
export function descendants(procs: ProcInfo[], root: number, children = childrenMap(procs)): ProcInfo[] {
  const out: ProcInfo[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** Program name without its directory, e.g. "/usr/bin/open" -> "open". Login shells ("-zsh") lose the dash. */
export function progName(comm: string): string {
  return path.basename(comm.trim()).replace(/^-/, '');
}

/**
 * Programs agents run their tool commands through: Claude Code uses `zsh -c`, Codex a shell,
 * possibly inside `sandbox-exec`. Long-lived helpers an agent starts itself (MCP servers such
 * as `node` or `npm exec …`) are started directly, not through one of these.
 */
export const COMMAND_LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh', 'sandbox-exec']);

/**
 * The processes doing the agent's current work: every subtree under one of the root's
 * shell children. MCP servers and other standing helpers are left out, so an idle agent
 * with MCP servers has no work processes.
 */
export function workDescendants(procs: ProcInfo[], root: number, children = childrenMap(procs)): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const c of children.get(root) ?? []) {
    if (!COMMAND_LAUNCHERS.has(progName(c.comm))) continue;
    out.push(c, ...descendants(procs, c.pid, children));
  }
  return out;
}

/** True when `info` is the same process that was recorded as (pid, start). */
export function sameProcess(info: ProcInfo | undefined, start: number | undefined): boolean {
  if (!info) return false;
  if (start === undefined) return true;
  return Math.abs(info.start - start) <= 2;
}

export function procKey(p: ProcInfo): string {
  return `${p.pid}:${Math.round(p.start)}`;
}
