// Which tool call caused a trip? Two clues:
// 1. The process tree. Agents run tool commands through a shell child; the shell subtree
//    that grew (process rules) or the newest one (other rules) belongs to the tool call
//    the hook saw just before that shell started.
// 2. Timing and wording. Otherwise, the last fitting tool call within the rule's window:
//    `open`/`osascript` for window floods, `rm`/`git`/`find` for deletes, and so on.
// The answer is a lead for the human, not proof; it is labelled "likely".

import os from 'node:os';
import path from 'node:path';
import { COMMAND_LAUNCHERS, childrenMap, descendants, progName } from './tree.ts';
import type { Culprit, FileSummary, ProcInfo, ToolCall } from './types.ts';
import { redactShort } from './redact.ts';

export interface CulpritQuery {
  /** The session's recorded tool calls, oldest first. */
  calls: ToolCall[];
  tripAt: number;
  /** How far back a call may be and still count as "recent" (ms). */
  lookbackMs: number;
  metric: string;
  procs?: ProcInfo[];
  /** The agent process. */
  root?: number;
  /** Program names the rule cares about (its `descendant_exec`). */
  hints?: string[];
}

const HINTS: [string, string[]][] = [
  ['windows.', ['open', 'osascript', 'xdg-open', 'qlmanage', 'screencapture']],
  ['fs.deleted', ['rm', 'rmdir', 'unlink', 'mv', 'find', 'git', 'rsync', 'trash', 'del', 'clean', 'prune']],
  ['fs.', ['cp', 'mv', 'rsync', 'tar', 'unzip', 'ditto', 'git', 'npm', 'pnpm', 'yarn', 'pip', 'cargo', 'sed', 'perl', 'find', 'touch', 'tee']],
  ['disk.', ['dd', 'cp', 'mv', 'rsync', 'docker', 'npm', 'pnpm', 'yarn', 'pip', 'brew', 'curl', 'wget', 'tar', 'unzip', 'ditto', 'xcodebuild', 'cargo', 'make', 'mkfile', 'fallocate']],
];

function words(text: string): Set<string> {
  return new Set(text.split(/[^A-Za-z0-9_.+-]+/).filter(Boolean).map(w => path.basename(w)));
}

function hintWords(metric: string, extra: string[] = []): string[] {
  const found = HINTS.find(([prefix]) => metric.startsWith(prefix));
  return [...(found?.[1] ?? []), ...extra];
}

export function findCulprit(q: CulpritQuery): Culprit | undefined {
  const calls = q.calls.filter(c => c.t <= q.tripAt + 1000);
  if (!calls.length) return undefined;

  if (q.procs && q.root && q.root > 1) {
    const children = childrenMap(q.procs);
    const shells = (children.get(q.root) ?? []).filter(c => COMMAND_LAUNCHERS.has(progName(c.comm)));
    if (shells.length) {
      const sized = shells.map(s => ({ s, n: 1 + descendants(q.procs!, s.pid, children).length }));
      const isProc = q.metric.startsWith('procs.');
      sized.sort(isProc ? (a, b) => b.n - a.n || b.s.start - a.s.start : (a, b) => b.s.start - a.s.start);
      const startMs = sized[0]!.s.start * 1000;
      // The hook runs just before the agent starts the shell (or before a permission prompt).
      const match = [...calls].reverse().find(c => c.kind === 'cmd' && c.t <= startMs + 2000);
      if (match && (isProc || match.t >= q.tripAt - q.lookbackMs)) return { ...match, how: 'process' };
    }
  }

  const recent = calls.filter(c => c.t >= q.tripAt - q.lookbackMs);
  const want = hintWords(q.metric, q.hints);
  const hinted = [...recent].reverse().find(c => {
    if (c.kind !== 'cmd') return false;
    const w = words(c.input);
    return want.some(h => w.has(h)) || (q.metric === 'fs.deleted' && /-delete\b/.test(c.input));
  });
  if (hinted) return { ...hinted, how: 'recent' };
  const lastCmd = [...recent].reverse().find(c => c.kind === 'cmd');
  if (lastCmd) return { ...lastCmd, how: 'recent' };
  return undefined;
}

/** Group changed paths by project-sized folder (four levels below `~`), with a few examples. */
export function summarizeFiles(paths: string[], home = os.homedir()): FileSummary {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const short = home && p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
    const parts = path.dirname(short).split(path.sep);
    const key = parts.slice(0, Math.min(parts.length, 4)).join(path.sep) || path.sep;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const folders = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([dir, n]) => ({ dir: redactShort(dir, 200, home), n }));
  const uniq = [...new Set(paths)];
  const pick = uniq.length <= 5 ? uniq : [...uniq.slice(0, 3), ...uniq.slice(-2)];
  return { total: paths.length, folders, examples: pick.map(p => redactShort(p, 200, home)) };
}

/** One line for humans: `Bash: rm -rf build (12s before)`. */
export function describeCulprit(c: Culprit, tripAt: number): string {
  const secs = Math.max(0, Math.round((tripAt - c.t) / 1000));
  const when = secs < 1 ? 'just before' : secs < 120 ? `${secs}s before` : `${Math.round(secs / 60)}m before`;
  return `${c.tool}: ${c.input || '(no details)'} (${when})`;
}
