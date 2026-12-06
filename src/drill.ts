// `agent-fuse drill`: a fire drill. Proves, on this machine, that the fuse really trips,
// really pauses, and that the hooks your agents run really block — without harming anything.
//
// Safety, by construction:
// - Everything runs with a temporary AGENT_FUSE_HOME and a temporary work folder, both
//   deleted afterwards. Your sessions, settings and config are never written.
// - Thresholds are lowered inside the drill only, so the synthetic load is tiny: at most
//   about 15 processes at once, 80 empty files, one busy CPU core for a few seconds. That is
//   far below the real rules, so the real daemon has nothing to act on.
// - Every drill process lives in one process group that is killed at the end, paused or not.
// - Rules that would need real windows, a filling disk or writes outside a temporary folder
//   are not drilled; their probes are only read.
// - No notifications (AGENT_FUSE_NO_NOTIFY) and no daemon (AGENT_FUSE_NO_DAEMON).

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, installedCommands } from './adapters/adapters.ts';
import { sameProcess } from './core/tree.ts';
import type { ProcInfo } from './core/types.ts';
import { createSampler, detectCapabilities, samplePs } from './probes/sampler.ts';
import { formatBytes } from './core/units.ts';

export interface DrillStep {
  name: string;
  ok: boolean | 'skipped';
  detail: string;
}

interface Scenario {
  rule: string;
  /** Lowered threshold for the drill (config override). */
  override: string;
  script: string;
  what: string;
}

const NODE = JSON.stringify(process.execPath);

export const SCENARIOS: Scenario[] = [
  {
    rule: 'process-explosion',
    override: '{ gte: 8 }',
    what: '12 sleeping child processes (limit lowered to 8)',
    script: 'i=0; while [ $i -lt 12 ]; do sleep 30 & i=$((i+1)); done; wait',
  },
  {
    rule: 'spawn-storm',
    override: '{ gte: 20, window: 10s }',
    what: '40 short processes, 5 at a time (limit lowered to 20 in 10s)',
    script: 'w=0; while [ $w -lt 8 ]; do for i in 1 2 3 4 5; do sleep 0.6 & done; wait; w=$((w+1)); done; sleep 30',
  },
  {
    rule: 'mass-delete',
    override: '{ gte: 40, window: 10s }',
    what: '80 empty files created and deleted (limit lowered to 40 in 10s)',
    script: 'sleep 1; mkdir junk && i=0; while [ $i -lt 80 ]; do : > junk/f$i; i=$((i+1)); done; sleep 1; rm -rf junk; sleep 30',
  },
  {
    rule: 'cpu-runaway',
    override: '{ gte: 50, for: 2s, action: [pause] }',
    what: 'one busy CPU core (limit lowered to 50% for 2s)',
    // `& wait` keeps sh as the session root: the CPU rule counts the root's descendants (in
    // hook mode the root is the agent itself, whose own CPU is not the point).
    script: `${NODE} -e 'const e = Date.now() + 25000; while (Date.now() < e) {}' & wait`,
  },
];

const NOT_DRILLED = 'window-flood, window-flood-agent, window-pileup (would open real windows), disk-floor, disk-drain (would fill the disk), outside-writes (would write outside a temporary folder)';

function cliPath(): string {
  // src/drill.ts (dev) or dist/drill.js (built): cli sits next to it.
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), path.basename(here).replace(/^drill/, 'cli'));
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function waitFor<T>(fn: () => T | undefined, ms: number, every = 100): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > end) return undefined;
    await sleep(every);
  }
}

function readEventsIn(home: string): Record<string, unknown>[] {
  try {
    return fs
      .readFileSync(path.join(home, 'events.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap(l => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function procState(pid: number): Promise<string> {
  return new Promise(resolve => execFile('ps', ['-o', 'stat=', '-p', String(pid)], (err, out) => resolve(err ? '' : out.trim())));
}

function descendantsOf(procs: ProcInfo[], root: number): ProcInfo[] {
  const kids = new Map<number, ProcInfo[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out: ProcInfo[] = [];
  const stack = [root];
  while (stack.length) for (const c of kids.get(stack.pop()!) ?? []) (out.push(c), stack.push(c.pid));
  return out;
}

function makeHome(base: string, ruleIds: string[], keep: string, override: string): string {
  const home = fs.mkdtempSync(path.join(base, 'home-'));
  const lines = ['interval: 250ms', 'protected_roots: []', 'snapshots: { on_trip: false }', 'rules:'];
  for (const id of ruleIds) lines.push(id === keep ? `  ${id}: ${override}` : `  ${id}: { enabled: false }`);
  fs.writeFileSync(path.join(home, 'config.yaml'), lines.join('\n') + '\n');
  return home;
}

/** Environment for drill processes: a throwaway state folder, and never GitHub mode (a drill
 *  run inside a workflow must not write annotations, outputs or the job summary). */
export function drillEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };
  for (const k of ['GITHUB_ACTIONS', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) delete env[k];
  return env;
}

/** One rule: run the harmless script under `agent-fuse run`, expect a trip and stopped processes. */
async function runScenario(s: Scenario, base: string, ruleIds: string[], timeoutMs: number): Promise<DrillStep> {
  const home = makeHome(base, ruleIds, s.rule, s.override);
  const work = fs.mkdtempSync(path.join(base, 'work-'));
  const started = Date.now();
  let child: ChildProcess | undefined;
  let tracked: ProcInfo[] = [];
  try {
    child = spawn(process.execPath, [cliPath(), 'run', '--', 'sh', '-c', s.script], {
      cwd: work,
      env: drillEnv(home),
      stdio: 'ignore',
      detached: true, // its own process group, so everything can be cleaned up at once
    });
    const runPid = child.pid!;
    const trip = await waitFor(() => readEventsIn(home).find(e => e.type === 'trip' && e.rule === s.rule), timeoutMs, 150);
    const procs = await samplePs();
    tracked = [procs.find(p => p.pid === runPid), ...descendantsOf(procs, runPid)].filter((p): p is ProcInfo => !!p);
    if (!trip) return { name: s.rule, ok: false, detail: `did not trip within ${timeoutMs / 1000}s (${s.what})` };
    const secs = ((Date.parse(String(trip.at)) - started) / 1000).toFixed(1);

    // The pause: every remembered process must really be stopped.
    const paused = await waitFor(() => {
      try {
        const list = JSON.parse(fs.readFileSync(path.join(home, 'paused.json'), 'utf8')) as { pid: number }[];
        return list.length ? list : undefined;
      } catch {
        return undefined;
      }
    }, 3000);
    if (!paused) return { name: s.rule, ok: false, detail: `tripped in ${secs}s but nothing was paused` };
    const states = await Promise.all(paused.map(p => procState(p.pid)));
    const stopped = states.filter(st => st.includes('T')).length;
    const ok = stopped === paused.length;
    return {
      name: s.rule,
      ok,
      detail: `${s.what}: tripped in ${secs}s, ${paused.length} process${paused.length === 1 ? '' : 'es'} paused${ok ? ' (checked: stopped)' : `, but only ${stopped} actually stopped`}`,
    };
  } finally {
    // Kill the whole group (SIGKILL also ends stopped processes), then make sure nothing is left.
    if (child?.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await new Promise<void>(r => (child!.exitCode !== null || child!.signalCode !== null ? r() : child!.once('exit', () => r())));
    }
    const now = await samplePs();
    const byPid = new Map(now.map(p => [p.pid, p]));
    for (const p of tracked) {
      if (sameProcess(byPid.get(p.pid), p.start)) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function runHookCommand(command: string, payload: object, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', command], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', d => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.on('error', () => resolve({ code: null, stderr: 'could not start the hook command' }));
    child.stdin!.end(JSON.stringify(payload));
  });
}

/** The hook command an agent really runs, against a throwaway state folder. */
async function hookDrill(agent: string, command: string, base: string): Promise<DrillStep> {
  const home = fs.mkdtempSync(path.join(base, 'hook-'));
  try {
    const env = drillEnv(home);
    const sid = `drill-${process.pid}-${Date.now()}`;
    const call = (tool_input: Record<string, unknown>) =>
      runHookCommand(command, { session_id: sid, hook_event_name: 'PreToolUse', cwd: home, tool_name: 'Bash', tool_input }, env);

    const normal = await call({ command: 'ls' });
    if (normal.code !== 0) return { name: `${agent} hook`, ok: false, detail: `a normal tool call was not allowed (exit ${normal.code}): ${normal.stderr.trim().slice(0, 200)}` };

    const tamper = await call({ command: 'agent-fuse uninstall' });
    if (tamper.code !== 2) return { name: `${agent} hook`, ok: false, detail: `"agent-fuse uninstall" was not blocked (exit ${tamper.code})` };

    // Pause the session the way the daemon does: a trip record next to the session file.
    const base = path.join(home, 'sessions', encodeURIComponent(`${agent}:${sid}`));
    if (!fs.existsSync(`${base}.json`)) return { name: `${agent} hook`, ok: false, detail: 'the hook did not register the session' };
    fs.writeFileSync(`${base}.trip.json`, JSON.stringify({ rule: 'fire-drill', message: 'fire drill', at: Date.now(), actions: ['pause'] }));
    const blocked = await call({ command: 'ls' });
    if (blocked.code !== 2) return { name: `${agent} hook`, ok: false, detail: `a paused session was not blocked (exit ${blocked.code})` };
    return { name: `${agent} hook`, ok: true, detail: 'the installed hook allows a normal call (exit 0), blocks a paused session (exit 2) and blocks "agent-fuse uninstall" (exit 2)' };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export interface DrillOptions {
  only?: string[];
  hooks?: boolean;
  timeoutMs?: number;
  home?: string;
  log?: (line: string) => void;
}

export async function runDrill(o: DrillOptions = {}): Promise<DrillStep[]> {
  const log = o.log ?? (() => {});
  const home = o.home ?? os.homedir();
  const steps: DrillStep[] = [];
  const push = (s: DrillStep) => {
    steps.push(s);
    log(`  ${s.ok === 'skipped' ? '–' : s.ok ? '✓' : '✗'} ${s.name.padEnd(18)} ${s.detail}`);
  };

  log('Probes (read only)');
  const caps = await detectCapabilities();
  const snap = await createSampler(caps)();
  push({ name: 'processes', ok: caps.procs !== 'none' && (snap.procs?.length ?? 0) > 0, detail: `${snap.procs?.length ?? 0} visible via ${caps.procs}${caps.cpu ? ', with CPU time' : ''}` });
  push({
    name: 'windows',
    ok: caps.windows ? true : 'skipped',
    detail: caps.windows ? `counted for ${Object.keys(snap.windows ?? {}).length} apps` : 'not available here, so the window rules cannot work',
  });
  push({ name: 'disk', ok: snap.diskFree !== undefined, detail: snap.diskFree !== undefined ? `${formatBytes(snap.diskFree)} free` : 'free space unknown' });

  const ruleIds = fs.readdirSync(path.join(path.dirname(cliPath()), '..', 'rules')).filter(n => !n.startsWith('.'));
  const chosen = SCENARIOS.filter(s => !o.only?.length || o.only.includes(s.rule));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-drill-'));
  try {
    log('');
    log('Drills (a harmless script under `agent-fuse run`, limits lowered inside the drill only)');
    for (const s of chosen) push(await runScenario(s, base, ruleIds, o.timeoutMs ?? 20_000));
    if (!o.only?.length) push({ name: 'not drilled', ok: 'skipped', detail: NOT_DRILLED });

    if (o.hooks !== false) {
      log('');
      log('Installed hooks (the exact command each agent runs, pointed at a throwaway state folder)');
      for (const adapter of Object.values(ADAPTERS)) {
        const [command] = installedCommands(adapter, home);
        if (!command) push({ name: `${adapter.name} hook`, ok: 'skipped', detail: `not installed (${adapter.settingsPath(home).replace(home, '~')})` });
        else push(await hookDrill(adapter.name, command, base));
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return steps;
}
