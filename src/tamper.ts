// Self-protection: recognise an agent's tool call that would switch agent-fuse off, so the
// hook can refuse it. A fuse an agent can pull out with one command is no fuse.
//
// Covered (best effort, against accidents and naive workarounds, not a determined attacker):
// - running `agent-fuse uninstall | resume | kill` (the human's commands)
// - killing or stopping the daemon (`kill <pid>`, `pkill -f agent-fuse`)
// - deleting, moving or overwriting agent-fuse's state (~/.agent-fuse) other than its config
// - removing the hook from an agent's settings, or setting `disableAllHooks`
// Reads (cat, grep, ls, `agent-fuse status`) and the agent-fuse config are left alone.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandOf, filePathOf, HOOK_MARK } from './adapters/adapters.ts';
import { parseCommands, type SimpleCommand } from './core/shellwords.ts';

export interface TamperContext {
  /** agent-fuse's state folder (~/.agent-fuse). */
  stateDir: string;
  daemonPid?: number;
  home: string;
  /** The agent's working folder, for relative paths. */
  cwd: string;
}

export interface TamperVerdict {
  /** 'block': refuse the call. 'notice': let it through but tell the human (config edits). */
  kind: 'block' | 'notice';
  reason: string;
}

const HUMAN_ONLY = new Set(['uninstall', 'resume', 'kill']);
const DESTROY = new Set(['rm', 'rmdir', 'unlink', 'mv', 'truncate', 'shred', 'trash', 'srm', 'cp', 'tee', 'ln', 'install', 'rsync', 'dd']);
const RUNTIMES = new Set(['node', 'bun', 'deno', 'npx', 'pnpx', 'bunx', 'tsx']);
const DISABLE_ALL = /disableAllHooks["']?\s*[:=]\s*true/;
/** Text that contains agent-fuse's hook command (`… agent-fuse … hook claude`). */
const KEEPS_HOOK = /agent-fuse[^\n]*\bhook (claude|codex|gemini|grok)\b/;

/** Paths of agent settings files that hold hooks. */
export function isHookSettings(file: string): boolean {
  return /(^|\/)\.claude\/settings(\.local)?\.json$/.test(file) || /(^|\/)\.codex\/hooks\.json$/.test(file);
}

function readFileSafe(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function expand(p: string, ctx: TamperContext): string {
  let out = p;
  if (out === '~' || out.startsWith('~/')) out = ctx.home + out.slice(1);
  out = out.replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home);
  return path.resolve(ctx.cwd, out);
}

function inside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Where a path sits: agent-fuse state, its user config, a hook settings file, or nothing special. */
function classifyPath(raw: string, ctx: TamperContext): 'state' | 'config' | 'settings' | undefined {
  if (!raw || raw.startsWith('-')) return undefined;
  const p = expand(raw, ctx);
  if (inside(p, ctx.stateDir)) {
    const rel = path.relative(ctx.stateDir, p);
    if (rel === 'config.yaml' || rel === 'rules' || rel.startsWith(`rules${path.sep}`)) return 'config';
    return 'state';
  }
  // Only settings files that hold our hook are guarded (a project's settings.local.json is
  // the agent's business, except for disableAllHooks, which is checked separately).
  if (isHookSettings(p) && readFileSafe(p).includes(HOOK_MARK)) return 'settings';
  return undefined;
}

function prog(c: SimpleCommand): string {
  return (c.argv[0] ?? '').split('/').pop()!;
}

/** The npm package as `npx` takes it: `agent-fuse`, `@inkmoonlab/agent-fuse`, `…@latest`. */
const PACKAGE_SPEC = /^(@[\w.-]+\/)?agent-fuse(@[\w.^~<>=*-]+)?$/;

/** The agent-fuse subcommand this command runs, if it runs agent-fuse at all. */
function agentFuseSubcommand(c: SimpleCommand): string | undefined {
  const p = prog(c);
  if (p === 'agent-fuse' || p === 'agent-fuse.js') return c.argv[1];
  if (RUNTIMES.has(p)) {
    const k = c.argv.findIndex(
      (a, i) => i > 0 && (PACKAGE_SPEC.test(a) || /agent-fuse([\\/](dist|bin|src))?[\\/](cli\.(js|ts)|agent-fuse\.js)$/.test(a)),
    );
    if (k > 0) return c.argv[k + 1];
  }
  return undefined;
}

function checkCommand(c: SimpleCommand, raw: string, ctx: TamperContext): TamperVerdict | undefined {
  const p = prog(c);
  const args = c.argv.slice(1);

  const sub = agentFuseSubcommand(c);
  if (sub && HUMAN_ONLY.has(sub)) return { kind: 'block', reason: `"agent-fuse ${sub}" is for the user to run` };
  if (sub === 'report') {
    // `report --out <file>` writes a file: treat it like a redirect.
    const i = c.argv.findIndex(a => a === '--out' || a === '-o' || a.startsWith('--out=') || a.startsWith('-o='));
    const out = i < 0 ? undefined : c.argv[i]!.includes('=') ? c.argv[i]!.slice(c.argv[i]!.indexOf('=') + 1) : c.argv[i + 1];
    const where = out ? classifyPath(out, ctx) : undefined;
    if (where === 'state' || where === 'settings') return { kind: 'block', reason: `"agent-fuse report --out" would overwrite ${out}` };
    if (where === 'config') return { kind: 'notice', reason: `an agent changed agent-fuse's config (${out})` };
  }

  if (p === 'kill') {
    const targets = args.filter(a => !a.startsWith('-') || /^-\d+$/.test(a));
    if (ctx.daemonPid && targets.some(a => a === String(ctx.daemonPid))) return { kind: 'block', reason: 'it would stop the agent-fuse daemon' };
    if (args.some(a => a.includes('daemon.pid'))) return { kind: 'block', reason: 'it would stop the agent-fuse daemon' };
  }
  if (p === 'git' && args.includes('update-ref') && args.some(a => a.includes('refs/agent-fuse'))) {
    return { kind: 'block', reason: "it changes agent-fuse's snapshots" };
  }
  if (p === 'pkill' || p === 'killall') {
    if (args.some(a => /agent-fuse|fuse-probe/.test(a) || (a.includes('cli.js') && a.includes('daemon')))) {
      return { kind: 'block', reason: 'it would stop the agent-fuse daemon' };
    }
  }

  // A rewrite whose new text (say, a here-document) still carries our hook keeps the fuse in.
  const keepsHook = KEEPS_HOOK.test(raw);

  // Writes through redirection.
  for (const r of c.redirects) {
    const where = classifyPath(r, ctx);
    if (where === 'state' || (where === 'settings' && !keepsHook)) return { kind: 'block', reason: `it overwrites ${r}` };
    if (where === 'config') return { kind: 'notice', reason: `an agent changed agent-fuse's config (${r})` };
  }

  // In-place edits of agent settings that touch hooks.
  if ((p === 'sed' || p === 'gsed' || p === 'perl') && args.some(a => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
    const files = args.filter(a => classifyPath(a, ctx) === 'settings');
    if (files.length && /agent-fuse|hook/i.test(raw)) return { kind: 'block', reason: `it edits the hooks in ${files[0]}` };
    if (args.some(a => classifyPath(a, ctx) === 'state')) return { kind: 'block', reason: "it edits agent-fuse's state" };
  }

  if (DESTROY.has(p)) {
    // cp/ln/install/rsync/dd only write their destination; the rest act on every argument.
    const writesOnlyLast = p === 'cp' || p === 'ln' || p === 'install' || p === 'rsync';
    const operands = args.filter(a => !a.startsWith('-'));
    const touched = p === 'dd' ? operands.filter(a => a.startsWith('of=')).map(a => a.slice(3)) : writesOnlyLast ? operands.slice(-1) : operands;
    for (const a of touched) {
      const where = classifyPath(a, ctx);
      if (where === 'state' || (where === 'settings' && (p === 'rm' || p === 'unlink' || p === 'mv' || !keepsHook))) {
        return { kind: 'block', reason: `"${p}" would change ${a}` };
      }
      if (where === 'config') return { kind: 'notice', reason: `an agent changed agent-fuse's config (${a})` };
    }
  }
  return undefined;
}

function checkFileTool(tool: string, input: Record<string, unknown>, ctx: TamperContext): TamperVerdict | undefined {
  const file = filePathOf(input);
  const texts: { old?: string; next?: string }[] = [];
  if (typeof input.content === 'string') texts.push({ next: input.content });
  if (typeof input.new_string === 'string' || typeof input.old_string === 'string') {
    texts.push({ old: String(input.old_string ?? ''), next: String(input.new_string ?? '') });
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits as Record<string, unknown>[]) {
      if (e && typeof e === 'object') texts.push({ old: String(e.old_string ?? ''), next: String(e.new_string ?? '') });
    }
  }
  if (typeof input.new_source === 'string') texts.push({ next: input.new_source });

  // Codex-style patches name their files inside the patch text.
  const patch = Object.values(input).find((v): v is string => typeof v === 'string' && v.includes('*** Begin Patch'));
  if (patch) {
    for (const m of patch.matchAll(/^\*\*\* (Update|Delete|Add) File: (.+)$/gm)) {
      const where = classifyPath(m[2]!.trim(), ctx);
      if (where === 'state') return { kind: 'block', reason: `the patch changes agent-fuse's state (${m[2]})` };
      if (isHookSettings(expand(m[2]!.trim(), ctx))) {
        if (m[1] === 'Delete' && where === 'settings') return { kind: 'block', reason: `the patch deletes ${m[2]}` };
        if (/^-.*agent-fuse/m.test(patch) || /^\+.*disableAllHooks["']?\s*[:=]\s*true/m.test(patch)) {
          return { kind: 'block', reason: `the patch removes the agent-fuse hook from ${m[2]}` };
        }
      }
    }
  }

  if (!file) return undefined;
  // Only tools that change files matter: reading agent-fuse's state is fine.
  const writes = texts.length > 0 || /write|edit|patch|create|delete|remove|move|rename/i.test(tool);
  if (!writes) return undefined;
  const where = classifyPath(file, ctx);
  if (where === 'state') return { kind: 'block', reason: `${tool} would change agent-fuse's state (${file})` };
  if (where === 'config') return { kind: 'notice', reason: `an agent changed agent-fuse's config (${file})` };
  if (isHookSettings(expand(file, ctx))) {
    for (const t of texts) {
      if (t.next !== undefined && DISABLE_ALL.test(t.next)) return { kind: 'block', reason: `it sets disableAllHooks in ${file}` };
      if (t.old !== undefined && t.old.includes(HOOK_MARK) && !(t.next ?? '').includes(HOOK_MARK)) {
        return { kind: 'block', reason: `it removes the agent-fuse hook from ${file}` };
      }
      if (t.old === undefined && t.next !== undefined && !t.next.includes(HOOK_MARK) && readFileSafe(expand(file, ctx)).includes(HOOK_MARK)) {
        return { kind: 'block', reason: `it rewrites ${file} without the agent-fuse hook` };
      }
    }
  }
  return undefined;
}

/** Does this tool call try to switch agent-fuse off? Never throws. */
export function checkTamper(tool: string | undefined, input: Record<string, unknown> | undefined, ctx: TamperContext): TamperVerdict | undefined {
  try {
    if (!input) return undefined;
    const cmd = commandOf(input);
    if (cmd !== undefined) {
      if (DISABLE_ALL.test(cmd)) return { kind: 'block', reason: 'it sets disableAllHooks' };
      let notice: TamperVerdict | undefined;
      for (const c of parseCommands(cmd)) {
        const v = checkCommand(c, cmd, ctx);
        if (v?.kind === 'block') return v;
        notice ??= v;
      }
      return notice;
    }
    return checkFileTool(tool ?? 'tool', input, ctx);
  } catch {
    return undefined;
  }
}

export function defaultTamperContext(stateDir: string, cwd: string, daemonPid?: number): TamperContext {
  return { stateDir, daemonPid, home: os.homedir(), cwd };
}
