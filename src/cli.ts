// agent-fuse command line.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { killSessions, resumeSessions } from './actions/control.ts';
import { listSnapshots } from './actions/snapshot.ts';
import { ADAPTERS, hookCommand, isInstalled, patchHooks, stableNodePath } from './adapters/adapters.ts';
import { bundledRulesDir, loadAllRules, loadConfig } from './config.ts';
import { runRuleCases } from './core/cases.ts';
import { describeCulprit } from './core/culprit.ts';
import { formatValue } from './core/engine.ts';
import { loadRulesFromDir } from './core/rules.ts';
import { sameProcess } from './core/tree.ts';
import { formatDuration } from './core/units.ts';
import { cliEntry, daemonStatus, ensureDaemon, runDaemon, stopDaemon } from './daemon.ts';
import { runHook } from './hook.ts';
import { runDrill, SCENARIOS } from './drill.ts';
import { readLive, renderTop, wantLive, type LiveSession } from './live.ts';
import { buildReport, tripIndex } from './report.ts';
import { detectCapabilities, samplePs } from './probes/sampler.ts';
import { runCommand } from './run.ts';
import { pausedList, paths, readEvents, registry } from './state/store.ts';
import { VERSION } from './version.ts';

const HELP = `agent-fuse ${VERSION} — a circuit breaker for local AI coding agents

Usage:
  agent-fuse run -- <command> [args]   Run a command (any agent) under the fuse
      [--on-trip kill|pause|notify] [--rules a,b] [--fail-on-trip] [--github]
                                       (CI: kill on trip; --github is automatic on GitHub Actions)
  agent-fuse install [claude|codex|all] Add the fuse hook to your agents (backs up settings first)
  agent-fuse uninstall [claude|codex|all]
  agent-fuse status                    Sessions, trips and paused processes
  agent-fuse resume [session|--all]    Continue paused work and unblock the agent
  agent-fuse kill <session>            Stop a session's work for good
  agent-fuse log [-n 20]               Recent trips and actions
  agent-fuse report [n] [--out file]   Incident report (Markdown) for the latest trip, or the nth latest
  agent-fuse report --list             Number the trips to choose from
  agent-fuse top [--once]              Live view: sessions, and how close each rule is to tripping
  agent-fuse doctor                    Check what this machine lets agent-fuse see
  agent-fuse drill [--only rule,...]   Fire drill: prove the fuse trips, pauses and blocks here (safe,
                                       temporary folders, lowered limits; add --no-hooks to skip hooks)
  agent-fuse restart                   Restart the background daemon (after an upgrade or config change)
  agent-fuse snapshots [dir]           Git snapshots agent-fuse took of a project, and how to restore them
  agent-fuse rules [--test] [dir]      List rules, or run their test cases

Data lives in ${paths.root()} (override with AGENT_FUSE_HOME).`;

const listProcs = () => samplePs();

function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function resolveSession(arg: string | undefined): string[] | undefined {
  const all = registry.list();
  if (!arg) {
    const tripped = all.filter(s => s.tripped);
    if (tripped.length === 1) return [tripped[0]!.id];
    if (tripped.length === 0) {
      console.error('No paused sessions.');
      return [];
    }
    console.error('Several sessions are paused; name one, or use --all:');
    for (const s of tripped) console.error(`  ${s.id}`);
    return undefined;
  }
  const matches = all.filter(s => s.id === arg || s.id.endsWith(`:${arg}`) || s.id.startsWith(arg));
  if (matches.length === 1) return [matches[0]!.id];
  if (pausedList.read().some(p => p.session === arg)) return [arg];
  console.error(matches.length ? `"${arg}" matches several sessions; be more specific.` : `No session "${arg}". See: agent-fuse status`);
  return undefined;
}

/** A path with the home folder shortened to ~. */
function tilde(p: string): string {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

async function status(json: boolean): Promise<number> {
  const sessions = registry.list();
  const paused = pausedList.read();
  const daemon = daemonStatus();
  if (json) {
    console.log(JSON.stringify({ daemon: daemon ?? null, sessions, paused }, null, 2));
    return 0;
  }
  console.log(daemon ? `daemon: running (pid ${daemon.pid})` : 'daemon: not running (hooks start it when an agent works)');
  if (!sessions.length) console.log('sessions: none');
  for (const s of sessions) {
    const state = s.tripped ? `\x1b[31mPAUSED\x1b[0m — ${s.tripped.message} (${s.tripped.rule}, ${age(Date.now() - s.tripped.at)})` : 'watching';
    console.log(`  ${s.id}  [${s.agent}${s.pid ? ` pid ${s.pid}` : ', pid unknown'}]  ${tilde(s.cwd)}`);
    console.log(`      ${state}; last seen ${age(Date.now() - s.lastSeen)}`);
    const t = s.tripped;
    if (t?.culprit) console.log(`      likely cause: ${describeCulprit(t.culprit, t.at)}`);
    if (t?.files) {
      console.log(`      files: ${t.files.total} — ${t.files.folders.map(f => `${f.dir} (${f.n})`).join(', ')}`);
    }
    if (t?.snapshot) console.log(`      snapshot: ${t.snapshot.ref} in ${t.snapshot.repo}`);
  }
  if (paused.length) {
    console.log(`paused processes: ${paused.length}`);
    for (const p of paused.slice(0, 8)) console.log(`  ${p.pid}  ${path.basename(p.comm)}  (${p.session}, ${p.rule})`);
    if (paused.length > 8) console.log(`  … and ${paused.length - 8} more (agent-fuse status --json lists all)`);
    console.log('resume with: agent-fuse resume   ·   stop with: agent-fuse kill <session>');
  }
  return 0;
}

async function doctor(): Promise<number> {
  let problems = 0;
  const caps = await detectCapabilities();
  console.log(`platform: ${caps.platform}`);
  console.log(`processes: ${caps.procs === 'none' ? 'NOT AVAILABLE' : caps.procs}${caps.cpu ? ' (with CPU time)' : ''}`);
  console.log(`windows: ${caps.windows ? `yes (${caps.helper})` : 'no'}`);
  console.log(`disk: ${caps.disk ? 'yes' : 'no'}`);
  for (const n of caps.notes) console.log(`  note: ${n}`);
  if (caps.procs === 'none') problems++;

  const { config, errors: cfgErr } = loadConfig();
  const { rules, errors: ruleErr } = loadAllRules(config);
  console.log(`rules: ${rules.filter(r => r.enabled).length} enabled of ${rules.length}`);
  for (const e of [...cfgErr, ...ruleErr]) {
    console.log(`  error: ${e}`);
    problems++;
  }
  console.log(`protected folders: ${config.protectedRoots.join(', ') || 'none'}`);

  for (const a of Object.values(ADAPTERS)) {
    console.log(`hook ${a.name}: ${isInstalled(a, os.homedir()) ? 'installed' : 'not installed'} (${a.settingsPath(os.homedir())})`);
  }
  const d = daemonStatus();
  console.log(`daemon: ${d ? `running (pid ${d.pid})` : 'not running'}`);

  // Stuck processes: remembered as paused, still stopped, but no session is tripped.
  const procs = await listProcs();
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const trippedIds = new Set(registry.list().filter(s => s.tripped).map(s => s.id));
  const orphans = pausedList.read().filter(p => sameProcess(byPid.get(p.pid), p.start) && !trippedIds.has(p.session));
  if (orphans.length) {
    problems++;
    console.log(`stuck: ${orphans.length} process(es) still stopped with no paused session. Fix: agent-fuse resume --all`);
  }
  console.log(problems ? `\n${problems} problem(s) found.` : '\nAll good.');
  return problems ? 1 : 0;
}

async function snapshotsCommand(dir: string | undefined): Promise<number> {
  const listing = await listSnapshots(path.resolve(dir ?? process.cwd()));
  if (!listing) {
    console.log(`${dir ?? process.cwd()} is not inside a git repository.`);
    const recent = readEvents(500).filter(e => e.type === 'snapshot').slice(-10);
    if (recent.length) {
      console.log('\nRecent snapshots in other projects:');
      for (const e of recent) console.log(`  ${String(e.at)}  ${String(e.repo)}  ${String(e.ref)}`);
    }
    return 1;
  }
  if (!listing.snapshots.length) {
    console.log(`No agent-fuse snapshots in ${listing.repo}.`);
    return 0;
  }
  console.log(`Snapshots in ${listing.repo} (newest first):`);
  for (const sn of listing.snapshots) console.log(`  ${sn.date}  ${sn.ref.replace('refs/agent-fuse/snapshots/', '')}  ${sn.subject.replace(/^agent-fuse snapshot: /, '')}`);
  const ref = listing.snapshots[0]!.ref;
  console.log(`
A snapshot holds every file of the project as it was (untracked files too, ignored ones not).
  see what changed since:   git -C "${listing.repo}" diff ${ref}
  get one file back:        git -C "${listing.repo}" show ${ref}:<path> > <path>
  put every file back:      git -C "${listing.repo}" restore --source=${ref} --worktree -- .
(The last one overwrites files in the project with the snapshot's version; files created later are kept.)`);
  return 0;
}

async function drillCommand(only: string | undefined, hooks: boolean): Promise<number> {
  const wanted = only?.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = wanted?.filter(w => !SCENARIOS.some(s => s.rule === w)) ?? [];
  if (unknown.length) {
    console.error(`No drill for ${unknown.join(', ')}. Drills: ${SCENARIOS.map(s => s.rule).join(', ')}.`);
    return 2;
  }
  console.log('agent-fuse fire drill. Everything runs in temporary folders with lowered limits;');
  console.log('your sessions, settings and agents are not touched, and no windows are opened.\n');
  const steps = await runDrill({ only: wanted, hooks, log: line => console.log(line) });
  const failed = steps.filter(s => s.ok === false);
  const passed = steps.filter(s => s.ok === true).length;
  console.log(failed.length ? `\n${failed.length} check(s) failed, ${passed} passed.` : `\nAll ${passed} checks passed.`);
  return failed.length ? 1 : 0;
}

async function topCommand(once: boolean): Promise<number> {
  const fallback = (): LiveSession[] =>
    registry.list().map(s => ({ id: s.id, agent: s.agent, cwd: s.cwd, mode: s.mode, active: false, tripped: s.tripped?.rule, work: 0, lastSeen: s.lastSeen }));
  const frame = (color: boolean, footer?: string) =>
    renderTop(readLive(), { color, footer, width: process.stdout.columns ?? 100, fallbackSessions: fallback(), daemonPid: daemonStatus()?.pid });
  wantLive();
  const asked = Date.now();
  if (once || !process.stdout.isTTY || !process.stdin.isTTY) {
    // Wait up to 3 s for a view made after we asked, while a watcher runs.
    const watched = () => daemonStatus() || readLive().length || registry.list().some(s => s.mode === 'run');
    while (Date.now() - asked < 3000 && watched() && !readLive().some(v => v.at >= asked)) {
      await new Promise(r => setTimeout(r, 200));
    }
    process.stdout.write(frame(false));
    return 0;
  }

  const stdin = process.stdin;
  let done = () => {};
  const finished = new Promise<void>(r => (done = r));
  process.stdout.write('\x1b[?1049h\x1b[?25l'); // alternate screen, hide the cursor
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', (b: Buffer) => {
    const k = b.toString();
    if (k === 'q' || k === 'Q' || k === '\x03' || k === '\x1b') done();
  });
  process.once('SIGTERM', () => done());
  const draw = () => {
    wantLive();
    process.stdout.write(`\x1b[H\x1b[2J${frame(true, 'q to quit')}`);
  };
  draw();
  const timer = setInterval(draw, 1000);
  try {
    await finished;
  } finally {
    clearInterval(timer);
    process.stdout.write('\x1b[?25h\x1b[?1049l');
    stdin.setRawMode(false);
    stdin.pause();
  }
  return 0;
}

function reportCommand(arg: string | undefined, list: boolean, out: string | undefined): number {
  if (list) {
    const lines = tripIndex();
    console.log(lines.length ? lines.join('\n') : 'No trips recorded yet.');
    return 0;
  }
  const nth = arg === undefined || arg === 'last' ? 1 : Number(arg);
  if (!Number.isInteger(nth) || nth < 1) {
    console.error('Usage: agent-fuse report [n] [--out file]   (n = 1 for the latest trip; see --list)');
    return 2;
  }
  const { config } = loadConfig();
  const text = buildReport({ nth, rules: loadAllRules(config).rules });
  if (!text) {
    console.error(nth === 1 ? 'No trips recorded yet.' : `There is no trip number ${nth} (see agent-fuse report --list).`);
    return 1;
  }
  if (out) {
    fs.writeFileSync(out, text, { mode: 0o600 });
    console.log(`Wrote ${out}. Read it before sharing.`);
  } else process.stdout.write(text);
  return 0;
}

async function install(which: string | undefined, uninstall: boolean, dryRun: boolean): Promise<number> {
  const names = !which || which === 'all' ? Object.keys(ADAPTERS) : [which];
  for (const n of names) {
    const adapter = ADAPTERS[n];
    if (!adapter) {
      console.error(`Unknown agent "${n}". Supported: ${Object.keys(ADAPTERS).join(', ')}`);
      return 2;
    }
    const cmd = uninstall ? undefined : hookCommand(stableNodePath(process.execPath), cliEntry(), n);
    try {
      const res = patchHooks(adapter, os.homedir(), cmd, dryRun);
      const what = uninstall ? 'removed from' : 'added to';
      if (!res.changed) console.log(`${n}: nothing to change (${res.file})`);
      else if (dryRun) console.log(`${n}: would be ${what} ${res.file}`);
      else console.log(`${n}: hook ${what} ${res.file}${res.backup ? ` (backup: ${res.backup})` : ''}`);
    } catch (e) {
      console.error(`${n}: ${(e as Error).message}`);
      return 1;
    }
  }
  if (!uninstall && !dryRun) {
    console.log('New agent sessions will be guarded. Codex asks you to trust new hooks once in its hook settings.');
  }
  return 0;
}

function rulesCommand(test: boolean, dir: string | undefined): number {
  if (dir) {
    const { rules, errors } = loadRulesFromDir(dir);
    for (const e of errors) console.log(`error: ${e}`);
    let failed = errors.length;
    for (const r of rules) {
      const results = test ? runRuleCases(r, path.join(dir, r.id)) : [];
      const bad = results.filter(x => !x.ok);
      failed += bad.length;
      console.log(`${bad.length ? '✖' : '✔'} ${r.id}${test ? `  (${results.length} cases)` : ''}`);
      for (const b of bad) console.log(`    ${path.basename(b.file)}: ${b.detail}`);
    }
    return failed ? 1 : 0;
  }
  const { config } = loadConfig();
  const { rules, errors } = loadAllRules(config);
  for (const e of errors) console.log(`error: ${e}`);
  for (const r of rules) {
    const d = r.detect;
    const limit = d.gte !== undefined ? `>= ${formatValue(d.metric, d.gte)}` : `<= ${formatValue(d.metric, d.lte!)}`;
    const cond = `${d.metric} ${d.agg}${d.window ? ` over ${formatDuration(d.window)}` : ''}${d.for ? ` for ${formatDuration(d.for)}` : ''} ${limit}`;
    console.log(`${r.enabled ? '●' : '○'} ${r.id.padEnd(20)} ${r.actions.join('+').padEnd(13)} ${cond}`);
  }
  if (test) return rulesCommand(true, bundledRulesDir());
  return errors.length ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const dash = argv.indexOf('--');
  const head = dash >= 0 ? argv.slice(0, dash) : argv;
  const tail = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    strict: false,
    options: {
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      test: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      list: { type: 'boolean' },
      once: { type: 'boolean' },
      only: { type: 'string' },
      'no-hooks': { type: 'boolean' },
      'on-trip': { type: 'string' },
      rules: { type: 'string' },
      'fail-on-trip': { type: 'boolean' },
      github: { type: 'boolean' },
      out: { type: 'string', short: 'o' },
      n: { type: 'string', short: 'n' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [cmd, arg] = positionals;
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  switch (cmd) {
    case 'run':
      return runCommand(tail.length ? tail : positionals.slice(1), {
        onTrip: typeof values['on-trip'] === 'string' ? (values['on-trip'] as 'kill') : undefined,
        rules: typeof values.rules === 'string' ? values.rules.split(',').map(r => r.trim()).filter(Boolean) : undefined,
        failOnTrip: values['fail-on-trip'] === true,
        github: values.github === true || (values.github === undefined && process.env.GITHUB_ACTIONS === 'true'),
      });
    case 'daemon':
      await runDaemon();
      return 0;
    case 'hook':
      return runHook(arg ?? '');
    case 'status':
      return status(values.json === true);
    case 'resume': {
      const ids = values.all ? 'all' : resolveSession(arg);
      if (ids === undefined) return 1;
      if (Array.isArray(ids) && ids.length === 0) return 0;
      const done = await resumeSessions(ids, { listProcs });
      console.log(`Resumed ${done.length} process(es)${ids === 'all' ? '' : ` in ${ids.join(', ')}`}. The agent can use tools again.`);
      return 0;
    }
    case 'kill': {
      const ids = resolveSession(arg);
      if (!ids?.length) return 1;
      const sessions = ids.map(id => registry.get(id)).filter(s => s !== undefined);
      const killed = await killSessions(sessions, { listProcs });
      console.log(`Stopped ${killed.length} process(es) in ${ids.join(', ')}.`);
      return 0;
    }
    case 'log': {
      const n = Number(values.n ?? 20) || 20;
      for (const e of readEvents(n)) {
        const { at, type, ...rest } = e;
        console.log(`${String(at)}  ${String(type).padEnd(14)} ${JSON.stringify(rest)}`);
      }
      return 0;
    }
    case 'doctor':
      return doctor();
    case 'drill':
      return drillCommand(typeof values.only === 'string' ? values.only : undefined, values['no-hooks'] !== true);
    case 'top':
      return topCommand(values.once === true);
    case 'report':
      return reportCommand(arg, values.list === true, typeof values.out === 'string' ? values.out : undefined);
    case 'snapshots':
      return snapshotsCommand(arg);
    case 'restart': {
      if (!(await stopDaemon())) {
        console.error('The daemon did not stop within 5 seconds.');
        return 1;
      }
      ensureDaemon();
      for (let i = 0; i < 30 && !daemonStatus(); i++) await new Promise(r => setTimeout(r, 100));
      const info = daemonStatus();
      console.log(info ? `Daemon restarted (pid ${info.pid}).` : 'Daemon stopped; it starts again with the next agent tool call.');
      return 0;
    }
    case 'install':
    case 'uninstall':
      return install(arg, cmd === 'uninstall', values['dry-run'] === true);
    case 'rules':
      return rulesCommand(values.test === true, arg);
    case undefined:
    case 'help':
      console.log(HELP);
      return 0;
    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      return 2;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
const self = path.resolve(fileURLToPath(import.meta.url));
const viaBin = invoked.endsWith(`${path.sep}agent-fuse.js`) || invoked.endsWith(`${path.sep}agent-fuse`);
if (invoked === self || viaBin) {
  main(process.argv.slice(2)).then(
    code => {
      // Hooks sit in the agent's critical path: leave immediately.
      if (process.argv[2] === 'hook') process.exit(code);
      process.exitCode = code;
    },
    err => {
      console.error(`agent-fuse: ${(err as Error).stack ?? err}`);
      process.exitCode = 1;
    },
  );
}
