// Agent adapters: how to install agent-fuse's hook into each agent, and how to read
// the hook payload it sends. Adding an agent = adding an entry here plus a fixture
// in test/fixtures/hooks/<agent>/ (see CONTRIBUTING.md).

import fs from 'node:fs';
import path from 'node:path';
import type { AgentName } from '../core/types.ts';
import { paths, writeJsonAtomic } from '../state/store.ts';

export interface HookEvent {
  sessionId: string;
  cwd: string;
  event: string;
  tool?: string;
  /** The tool's arguments, as the agent sent them (PreToolUse). */
  input?: Record<string, unknown>;
}

export interface Adapter {
  name: AgentName;
  /** The settings file the hook goes into, relative to the user's home. */
  settingsPath(home: string): string;
  /** Hook events agent-fuse needs from this agent. */
  events: string[];
  /** Event names that run before a tool call and can block it. */
  preToolEvents: string[];
  parseEvent(payload: unknown): HookEvent | undefined;
}

/** Marker that identifies agent-fuse's own hook entries, so uninstall removes only ours. */
export const HOOK_MARK = 'agent-fuse';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Claude Code and Codex share this payload shape: snake_case, hook_event_name, session_id, cwd. */
function parseSnakeCase(payload: unknown): HookEvent | undefined {
  if (!isObj(payload)) return undefined;
  const sessionId = payload.session_id;
  const event = payload.hook_event_name;
  if (typeof sessionId !== 'string' || !sessionId || typeof event !== 'string') return undefined;
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : undefined;
  const input = isObj(payload.tool_input) ? payload.tool_input : undefined;
  return { sessionId, cwd, event, tool, input };
}

/**
 * The shell command in a tool call, if it is one. Claude Code sends `command` as a string;
 * Codex's shape is not pinned down, so arrays (argv) are accepted and joined.
 */
export function commandOf(input: Record<string, unknown> | undefined): string | undefined {
  const c = input?.command ?? input?.cmd;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every(x => typeof x === 'string')) {
    // ["bash", "-lc", "<script>"] -> the script
    if (c.length === 3 && /(^|\/)(ba|z|da|k)?sh$/.test(c[0]!) && /^-\w*c$/.test(c[1]!)) return c[2]!;
    return c.join(' ');
  }
  return undefined;
}

/** The file a tool call reads or writes, if any. */
export function filePathOf(input: Record<string, unknown> | undefined): string | undefined {
  for (const k of ['file_path', 'path', 'notebook_path', 'filePath']) {
    const v = input?.[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

export const ADAPTERS: Record<string, Adapter> = {
  claude: {
    name: 'claude',
    settingsPath: home => path.join(home, '.claude', 'settings.json'),
    events: ['SessionStart', 'PreToolUse'],
    preToolEvents: ['PreToolUse'],
    parseEvent: parseSnakeCase,
  },
  codex: {
    name: 'codex',
    settingsPath: home => path.join(home, '.codex', 'hooks.json'),
    events: ['SessionStart', 'PreToolUse'],
    preToolEvents: ['PreToolUse'],
    parseEvent: parseSnakeCase,
  },
};

interface HookCommand {
  type: string;
  command?: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
}

function readSettings(file: string): Obj {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  const data = JSON.parse(text) as unknown;
  if (!isObj(data)) throw new Error(`${file} is not a JSON object; not touching it`);
  return data;
}

/** Copy the settings file to ~/.agent-fuse/backups before changing it. */
function backup(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  fs.mkdirSync(paths.backups(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // ".claude/settings.json" -> "claude-settings.json.<stamp>": no leading dot, so `ls` shows it.
  const dir = path.basename(path.dirname(file)).replace(/^\.+/, '');
  const dest = path.join(paths.backups(), `${dir}-${path.basename(file)}.${stamp}`);
  fs.copyFileSync(file, dest);
  return dest;
}

/** Remove agent-fuse's entries from a hooks object, leaving everyone else's untouched. */
function stripOurs(hooks: Obj): Obj {
  const out: Obj = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups;
      continue;
    }
    const kept = (groups as HookGroup[])
      .map(g => (isObj(g) && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter(h => !String(h.command ?? '').includes(HOOK_MARK)) } : g))
      .filter(g => !isObj(g) || !Array.isArray(g.hooks) || g.hooks.length > 0);
    if (kept.length) out[event] = kept;
  }
  return out;
}

export interface InstallResult {
  file: string;
  backup?: string;
  changed: boolean;
}

/** Add (or with `command` undefined, remove) agent-fuse's hook in an agent's settings. */
export function patchHooks(adapter: Adapter, home: string, command: string | undefined, dryRun = false): InstallResult {
  const file = adapter.settingsPath(home);
  const data = readSettings(file);
  const before = JSON.stringify(data);
  const hooks = stripOurs(isObj(data.hooks) ? data.hooks : {});
  if (command) {
    for (const event of adapter.events) {
      const groups = (Array.isArray(hooks[event]) ? hooks[event] : []) as HookGroup[];
      groups.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
      hooks[event] = groups;
    }
  }
  if (Object.keys(hooks).length) data.hooks = hooks;
  else delete data.hooks;
  const changed = JSON.stringify(data) !== before;
  if (!changed || dryRun) return { file, changed };
  const saved = backup(file);
  writeJsonAtomic(file, data);
  return { file, backup: saved, changed };
}

/** Is agent-fuse's hook present in this agent's settings? */
export function isInstalled(adapter: Adapter, home: string): boolean {
  try {
    const data = readSettings(adapter.settingsPath(home));
    return JSON.stringify(data.hooks ?? {}).includes(HOOK_MARK);
  } catch {
    return false;
  }
}

/** agent-fuse's hook commands as they stand in this agent's settings (usually one). */
export function installedCommands(adapter: Adapter, home: string): string[] {
  try {
    const hooks = readSettings(adapter.settingsPath(home)).hooks;
    if (!isObj(hooks)) return [];
    const found = new Set<string>();
    for (const groups of Object.values(hooks)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups as HookGroup[]) {
        for (const h of (isObj(g) && Array.isArray(g.hooks) ? g.hooks : [])) {
          if (typeof h.command === 'string' && h.command.includes(HOOK_MARK)) found.add(h.command);
        }
      }
    }
    return [...found];
  } catch {
    return [];
  }
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * A node path that survives upgrades. `process.execPath` under Homebrew is the versioned
 * Cellar path, which disappears on `brew upgrade` and would leave every hook failing;
 * the formula's `opt/<formula>` link keeps pointing at the current version.
 */
export function stableNodePath(execPath: string, realpath: (p: string) => string | undefined = realpathOrUndefined): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!m) return execPath;
  const link = `${m[1]}/opt/${m[2]}/bin/node`;
  const target = realpath(link);
  return target !== undefined && target === realpath(execPath) ? link : execPath;
}

export function hookCommand(nodePath: string, cliPath: string, agent: string): string {
  const q = (s: string) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
  return `${q(nodePath)} ${q(cliPath)} hook ${agent}`;
}
