// Find the agent process that ran a hook, by walking up the hook's parent chain.
//
// Example chain seen in the Claude desktop app (nearest first):
//   /bin/zsh
//   ~/Library/Application Support/Claude/claude-code/<ver>/.../claude.app/Contents/MacOS/claude   <- the agent
//   /Applications/Claude.app/Contents/Helpers/disclaimer
//   /Applications/Claude.app/Contents/MacOS/Claude                                                <- the desktop app (never this)
//
// Agent CLIs have lower-case executable names; desktop apps are capitalised, so the
// match is case-sensitive on purpose.

import { progName } from '../core/tree.ts';
import type { ProcInfo } from '../core/types.ts';

const AGENT_NAMES = /^(claude|codex|gemini|grok|grok-build|opencode|qwen|kimi)$/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh', 'env', 'login', 'sudo', 'nice', 'timeout', 'npx', 'npm']);
/** Never treat these as a session root: pausing their children would freeze unrelated work. */
const NEVER_ROOT = new Set(['launchd', 'init', 'systemd', 'tmux', 'tmux: server', 'screen', 'sshd', 'Terminal', 'iTerm2', 'kernel_task']);

function isAppBundleMain(comm: string): boolean {
  // /Applications/Foo.app/Contents/MacOS/Foo where the executable is capitalised (a desktop app).
  const m = /\.app\/Contents\/MacOS\/([^/]+)$/.exec(comm);
  return !!m && /^[A-Z]/.test(m[1]!);
}

/** Ancestors of `pid`, nearest first, from one process listing. */
export function ancestry(procs: ProcInfo[], pid: number, max = 16): ProcInfo[] {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const out: ProcInfo[] = [];
  let cur = byPid.get(pid);
  while (cur && out.length < max) {
    out.push(cur);
    if (cur.ppid <= 1 || cur.ppid === cur.pid) break;
    cur = byPid.get(cur.ppid);
  }
  return out;
}

/**
 * Pick the agent process from a hook's ancestry (nearest first, starting at the hook's
 * parent). Returns undefined when nothing safe can be found; the hook then still
 * blocks tool calls of tripped sessions, but agent-fuse cannot pause processes.
 */
export function resolveAgentRoot(chain: ProcInfo[]): ProcInfo | undefined {
  const known = chain.find(p => AGENT_NAMES.test(progName(p.comm)));
  if (known) return known;
  for (const p of chain) {
    const name = progName(p.comm);
    if (p.pid <= 1 || NEVER_ROOT.has(name) || isAppBundleMain(p.comm)) return undefined;
    if (SHELLS.has(name)) continue;
    return p;
  }
  return undefined;
}
