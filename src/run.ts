// `agent-fuse run -- <command>`: start any agent (or script) under the fuse.
// Works for agents without hooks. The watcher runs in this process.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { killSessions, resumeSessions } from './actions/control.ts';
import { loadAllRules, loadConfig } from './config.ts';
import type { Action, AgentName, Rule, Session } from './core/types.ts';
import { buildReport } from './report.ts';
import { createSampler, detectCapabilities, samplePs } from './probes/sampler.ts';
import { logEvent, pausedList, readEvents, registry } from './state/store.ts';
import { Watcher } from './watcher.ts';
import path from 'node:path';

function guessAgent(cmd: string): AgentName {
  const name = path.basename(cmd).toLowerCase();
  for (const a of ['claude', 'codex', 'gemini', 'grok'] as const) if (name.startsWith(a)) return a;
  return 'run';
}

export interface RunOptions {
  quiet?: boolean;
  /**
   * What a trip of a rule that acts (pauses or kills by default, or is named in `rules`) does:
   * kill (CI), pause, or notify (warn only). Rules that only notify by default, because
   * legitimate work trips them too (cpu-runaway, outside-writes), stay warnings.
   */
  onTrip?: 'kill' | 'pause' | 'notify';
  /** Only these rules; naming a rule makes it act. */
  rules?: string[];
  /** Exit non-zero after a trip even if the command itself succeeded. */
  failOnTrip?: boolean;
  /** GitHub Actions: error annotations, a step summary and step outputs. */
  github?: boolean;
}

const ON_TRIP: Record<string, Action[]> = { kill: ['kill', 'notify'], pause: ['pause', 'notify'], notify: ['notify'] };

/**
 * The rules a run uses, after --rules and --on-trip, and which of them act (`serious`): only
 * those count as a trip for the exit code and the `tripped` output; the rest are warnings.
 */
export function runRules(rules: Rule[], opts: RunOptions): { rules: Rule[]; errors: string[]; serious: Set<string> } {
  const errors: string[] = [];
  for (const id of opts.rules ?? []) if (!rules.some(r => r.id === id)) errors.push(`unknown rule "${id}"`);
  const named = !!opts.rules?.length;
  const serious = new Set<string>();
  const out = rules
    .filter(r => !named || opts.rules!.includes(r.id))
    .map(r => {
      const acts = named || r.actions.includes('pause') || r.actions.includes('kill');
      if (acts) serious.add(r.id);
      return { ...r, enabled: named ? true : r.enabled, actions: opts.onTrip && acts ? ON_TRIP[opts.onTrip]! : r.actions };
    });
  return { rules: out, errors, serious };
}

/** GitHub workflow command escaping (https://github.com/actions/toolkit, command.ts). */
function ghData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
function ghProp(s: string): string {
  return ghData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function appendFile(file: string | undefined, text: string): void {
  if (!file) return;
  try {
    fs.appendFileSync(file, text);
  } catch {
    // not fatal: the exit code still tells the story
  }
}

export async function runCommand(argv: string[], opts: RunOptions = {}): Promise<number> {
  if (argv.length === 0) {
    console.error('usage: agent-fuse run [--on-trip kill|pause|notify] [--rules a,b] [--fail-on-trip] [--github] -- <command> [args...]');
    return 2;
  }
  const say = (msg: string) => {
    if (!opts.quiet) process.stderr.write(opts.github ? `agent-fuse: ${msg}\n` : `\n\x1b[1;31magent-fuse:\x1b[0m ${msg}\n`);
  };
  if (opts.onTrip && !ON_TRIP[opts.onTrip]) {
    console.error(`--on-trip must be kill, pause or notify (not "${opts.onTrip}")`);
    return 2;
  }

  const { config, errors: configErrors } = loadConfig();
  const loaded = loadAllRules(config);
  const { rules, errors: ruleErrors, serious } = runRules(loaded.rules, opts);
  if (ruleErrors.length) {
    for (const e of ruleErrors) console.error(`agent-fuse: ${e}`);
    return 2;
  }
  for (const e of [...configErrors, ...loaded.errors]) say(e);
  const caps = await detectCapabilities();
  const sampler = createSampler(caps);

  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'inherit' });
  const exited = new Promise<number>(resolve => {
    child.on('exit', (c, sig) => resolve(c ?? (sig ? 128 + 9 : 1)));
  });
  const spawned = await new Promise<boolean>(resolve => {
    child.once('spawn', () => resolve(true));
    child.once('error', err => {
      say(`could not start ${argv[0]}: ${err.message}`);
      resolve(false);
    });
  });
  if (!spawned || child.pid === undefined) return 127;

  const id = `run-${child.pid}`;
  const first = await sampler();
  const me = (first.procs ?? (await samplePs())).find(p => p.pid === child.pid);
  const session: Session = {
    id,
    agent: guessAgent(argv[0]!),
    mode: 'run',
    pid: child.pid,
    pidStart: me?.start,
    cwd: process.cwd(),
    startedAt: Date.now(),
    lastSeen: Date.now(),
    owner: process.pid,
  };
  registry.put(session);
  logEvent({ type: 'session-start', session: id, agent: session.agent, cwd: session.cwd, mode: 'run', command: argv.join(' ') });

  let tripped = false;
  let lastTrip: { rule: string; message: string } | undefined;
  const warnings: string[] = [];
  const watcher = new Watcher({
    sampler,
    rules,
    config,
    owns: s => s.id === id,
    live: 'run',
    onTrip: (trip, sessions) => {
      if (!sessions.some(s => s.id === id)) return;
      const counts = serious.has(trip.rule.id);
      if (counts) {
        tripped = true;
        lastTrip = { rule: trip.rule.id, message: trip.message };
      } else warnings.push(`${trip.rule.id}: ${trip.message}`);
      const what = trip.rule.actions.includes('kill') ? 'stopped' : trip.rule.actions.includes('pause') ? 'paused' : 'warning';
      if (opts.github) {
        const level = !counts || (what === 'warning' && !opts.failOnTrip) ? 'warning' : 'error';
        process.stdout.write(`::${level} title=${ghProp(`agent-fuse ${trip.rule.id}`)}::${ghData(`${what}: ${trip.message}`)}\n`);
      }
      say(`${what} — ${trip.message} [rule ${trip.rule.id}]`);
      if (what === 'paused') {
        say(`resume: agent-fuse resume ${id}   ·   stop: agent-fuse kill ${id}   ·   or press Ctrl-C here to stop it`);
      }
    },
  });

  const timer = setInterval(() => {
    watcher.tick().catch(e => say(`watch failed: ${(e as Error).message}`));
  }, config.interval);

  const onSigint = async () => {
    if (!tripped && !registry.get(id)?.tripped) return; // the child got the same Ctrl-C and handles it
    say('stopping the paused command');
    await killSessions([session], { listProcs: async () => (await sampler()).procs ?? [] });
  };
  process.on('SIGINT', onSigint);

  const code = await exited;

  clearInterval(timer);
  watcher.close();
  process.off('SIGINT', onSigint);
  // Leftover stopped descendants (the command exited, its children did not) are continued, not orphaned.
  if (pausedList.read().some(p => p.session === id)) {
    await resumeSessions([id], { listProcs: async () => (await sampler()).procs ?? [] });
  }
  registry.remove(id);
  logEvent({ type: 'session-end', session: id, code });

  const exit = tripped && opts.failOnTrip && code === 0 ? 1 : code;
  if (opts.github) {
    const one = (s: string) => s.replace(/[\r\n]+/g, ' ');
    appendFile(
      process.env.GITHUB_OUTPUT,
      `tripped=${tripped}\nrule=${one(lastTrip?.rule ?? '')}\nmessage=${one(lastTrip?.message ?? '')}\nexit-code=${exit}\n`,
    );
    const extra = warnings.length ? `\nWarnings (rules that only notify):\n\n${warnings.map(w => `- ${w.replace(/[\r\n]+/g, ' ')}`).join('\n')}\n` : '';
    const summary = tripped
      ? (buildReport({ rules, events: readEvents(100_000).filter(e => e.type !== 'trip' || serious.has(String(e.rule))) }) ??
          `agent-fuse: ${lastTrip?.rule} tripped\n`) + extra
      : `### agent-fuse: no trips\n\n${rules.filter(r => r.enabled).length} rules watched \`${argv.join(' ').slice(0, 200).replace(/`/g, "'")}\`; nothing that stops the job crossed a limit.\n${extra}`;
    appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  }
  return exit;
}
