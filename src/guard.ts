// The library API: put a fuse around a process tree from your own Node code, for agent
// frameworks, test harnesses and CI scripts that start agents themselves.
//
//   import { guard } from '@inkmoonlab/agent-fuse';
//   const fuse = await guard({ pid: agent.pid, onTrip: t => console.warn(t.message) });
//   ...
//   await fuse.stop();
//
// It is the same watcher as `agent-fuse run`, in your process. The guarded tree shows up in
// `agent-fuse status` like any session, so `agent-fuse resume` works on it too. By default it
// uses only the bundled rules (repeatable results, whatever the user's config says), makes no
// git snapshots and shows no desktop notifications.

import { killSessions, resumeSessions } from './actions/control.ts';
import { bundledRulesDir, defaultConfig, loadAllRules, loadConfig, type Config } from './config.ts';
import { describeCulprit } from './core/culprit.ts';
import type { Heat } from './core/engine.ts';
import { applyOverride, loadRulesFromDir } from './core/rules.ts';
import type { Action, AgentName, Rule, Session } from './core/types.ts';
import { parseDuration } from './core/units.ts';
import { createSampler, detectCapabilities, samplePs } from './probes/sampler.ts';
import { logEvent, pausedList, registry } from './state/store.ts';
import { Watcher } from './watcher.ts';

/** Changes to one rule, as in config.yaml (`{ gte: 100, window: '10s', enabled: false }`). */
export interface RuleOverride {
  enabled?: boolean;
  gte?: number | string;
  lte?: number | string;
  window?: number | string;
  for?: number | string;
  cooldown?: number | string;
  action?: Action | Action[];
}

export interface GuardOptions {
  /** Root of the process tree to watch; its descendants are what gets paused. Default: this process. */
  pid?: number;
  /** The project folder, for the file rules. Default: process.cwd(). */
  cwd?: string;
  /** Shown in `agent-fuse status`. Default 'run'. */
  agent?: AgentName;
  /** Only these rule ids. Default: every enabled rule. */
  rules?: string[];
  /** Per-rule changes, as in config.yaml. */
  overrides?: Record<string, RuleOverride>;
  /**
   * What every trip does. Default: each rule's own action (pause for most).
   * 'report' only calls onTrip and records the trip.
   */
  action?: 'pause' | 'kill' | 'report';
  /** Also show a desktop notification. Default false. */
  notify?: boolean;
  /** Use the user's ~/.agent-fuse config and rules on top of the bundled ones. Default false. */
  userConfig?: boolean;
  /** Take a git snapshot of `cwd` when a trip pauses or kills. Default false. */
  snapshot?: boolean;
  /** Sampling interval, ms or '500ms'. Default 1s. */
  interval?: number | string;
  /** Folders outside `cwd` whose writes count for outside-writes. Default none. */
  protectedRoots?: string[];
  onTrip?: (trip: GuardTrip) => void;
}

export interface GuardTrip {
  rule: string;
  title: string;
  message: string;
  value: number;
  at: number;
  action: 'pause' | 'kill' | 'report';
  /** Processes paused or killed. */
  processes: number;
  /** The tool call or command that most likely caused it, when known. */
  culprit?: string;
}

export interface Fuse {
  /** The session id, as `agent-fuse status` shows it. */
  readonly session: string;
  readonly trips: readonly GuardTrip[];
  /** Paused (or killed) and not yet resumed. */
  readonly tripped: boolean;
  /** The oldest trip not yet returned by nextTrip (even one from before the call), else the next one; undefined after `timeoutMs`. */
  nextTrip(timeoutMs?: number): Promise<GuardTrip | undefined>;
  /** How close each rule is to tripping right now (hottest first). */
  heat(): Heat[];
  /** Continue paused processes and re-arm. Returns how many were continued. */
  resume(): Promise<number>;
  /** Kill the watched processes (never this process). Returns how many. */
  kill(): Promise<number>;
  /** Stop watching. Anything still paused is continued first. */
  stop(): Promise<void>;
}

function guardRules(o: GuardOptions, config: Config): Rule[] {
  const base = o.userConfig ? loadAllRules(config).rules : loadRulesFromDir(bundledRulesDir()).rules;
  const known = new Set(base.map(r => r.id));
  for (const id of [...(o.rules ?? []), ...Object.keys(o.overrides ?? {})]) {
    if (!known.has(id)) throw new Error(`agent-fuse: unknown rule "${id}" (known: ${[...known].join(', ')})`);
  }
  return base
    .filter(r => !o.rules || o.rules.includes(r.id))
    .map(r => (o.overrides?.[r.id] ? applyOverride(r, o.overrides[r.id]) : r))
    .map(r => {
      let actions: Action[] = o.action ? (o.action === 'report' ? [] : [o.action]) : r.actions.filter(a => a !== 'notify');
      if (o.notify) actions = [...actions, 'notify'];
      return { ...r, actions, enabled: o.rules ? true : r.enabled };
    });
}

export async function guard(o: GuardOptions = {}): Promise<Fuse> {
  const config: Config = o.userConfig ? loadConfig().config : defaultConfig();
  if (o.interval !== undefined) config.interval = Math.max(250, parseDuration(o.interval));
  config.protectedRoots = o.protectedRoots ?? [];
  config.snapshots = { ...config.snapshots, onTrip: o.snapshot === true, every: 0 };
  const rules = guardRules(o, config);

  const sampler = createSampler(await detectCapabilities());
  const pid = o.pid ?? process.pid;
  const me = ((await sampler()).procs ?? (await samplePs())).find(p => p.pid === pid);
  if (!me) throw new Error(`agent-fuse: no process ${pid}`);
  const id = `lib-${process.pid}-${pid}-${Date.now().toString(36)}`;
  const session: Session = {
    id,
    agent: o.agent ?? 'run',
    mode: 'run',
    pid,
    pidStart: me.start,
    cwd: o.cwd ?? process.cwd(),
    startedAt: Date.now(),
    lastSeen: Date.now(),
    owner: process.pid,
  };
  registry.put(session);
  logEvent({ type: 'session-start', session: id, agent: session.agent, cwd: session.cwd, mode: 'library', pid });

  const trips: GuardTrip[] = [];
  const waiters: ((t: GuardTrip) => void)[] = [];
  let handedOut = 0;
  const listProcs = async () => (await sampler()).procs ?? (await samplePs());
  const watcher = new Watcher({
    sampler,
    rules,
    config,
    owns: s => s.id === id,
    onTrip: (trip, sessions, outcome) => {
      if (!sessions.some(s => s.id === id) && sessions.length) return;
      const a = trip.rule.actions;
      const culprit = outcome.records.get(id)?.culprit;
      const t: GuardTrip = {
        rule: trip.rule.id,
        title: trip.rule.title,
        message: trip.message,
        value: trip.value,
        at: trip.at,
        action: a.includes('kill') ? 'kill' : a.includes('pause') ? 'pause' : 'report',
        processes: outcome.paused + outcome.killed,
        culprit: culprit ? describeCulprit(culprit, trip.at) : undefined,
      };
      trips.push(t);
      const w = waiters.shift();
      if (w) {
        handedOut++;
        w(t);
      }
      try {
        o.onTrip?.(t);
      } catch {
        // the caller's callback must not stop the watcher
      }
    },
  });

  let stopped = false;
  const tick = () => watcher.tick().catch(() => {});
  await tick();
  const timer = setInterval(tick, config.interval);
  timer.unref(); // a fuse never keeps the program alive on its own

  // If the program exits without stop(), leave a paused session registered so the daemon
  // adopts it and `agent-fuse status` / `resume` still see it; otherwise clean up.
  const onExit = () => {
    if (!pausedList.read().some(p => p.session === id)) registry.remove(id);
  };
  process.once('exit', onExit);

  return {
    session: id,
    trips,
    get tripped() {
      return !!registry.get(id)?.tripped;
    },
    nextTrip(timeoutMs?: number) {
      if (handedOut < trips.length) return Promise.resolve(trips[handedOut++]);
      return new Promise(resolve => {
        let wait: NodeJS.Timeout | undefined;
        const done = (t: GuardTrip | undefined) => {
          const i = waiters.indexOf(done);
          if (i >= 0) waiters.splice(i, 1);
          clearTimeout(wait);
          resolve(t);
        };
        if (timeoutMs !== undefined) wait = setTimeout(() => done(undefined), timeoutMs);
        waiters.push(done);
      });
    },
    heat() {
      return watcher.engine.heat(Date.now(), watcher.recorder.appNames);
    },
    async resume() {
      return (await resumeSessions([id], { listProcs })).length;
    },
    async kill() {
      return (await killSessions([session], { listProcs })).length;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      process.off('exit', onExit);
      await watcher.snapshotsDone;
      watcher.close();
      if (pausedList.read().some(p => p.session === id)) await resumeSessions([id], { listProcs });
      registry.remove(id);
      logEvent({ type: 'session-end', session: id });
    },
  };
}
