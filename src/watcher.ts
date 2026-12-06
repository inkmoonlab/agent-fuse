// The watch loop: sample the machine, record metrics, evaluate rules, act on trips.
// Used by the background daemon (hook sessions) and by `agent-fuse run` (one command).

import { killSessions, notify, pauseSessions, type ProcLister, type SignalFn } from './actions/control.ts';
import { gitSnapshot } from './actions/snapshot.ts';
import type { Config } from './config.ts';
import { Engine } from './core/engine.ts';
import { Recorder } from './core/recorder.ts';
import { SeriesStore } from './core/series.ts';
import { describeCulprit, findCulprit, summarizeFiles } from './core/culprit.ts';
import type { Clock, ProcInfo, Rule, Session, Trip, TripRecord } from './core/types.ts';
import { FsWatcher } from './probes/fswatch.ts';
import type { Sampler } from './probes/sampler.ts';
import { liveWanted, removeLive, writeLive } from './live.ts';
import { logEvent, pausedList, registry, resumeMarker, toolLog } from './state/store.ts';

export interface WatcherOptions {
  sampler: Sampler;
  rules: Rule[];
  config: Config;
  /** Which registered sessions this watcher is responsible for. */
  owns: (s: Session) => boolean;
  clock?: Clock;
  signal?: SignalFn;
  /** Extra pids never to signal (e.g. the daemon's own helpers). */
  protect?: Set<number>;
  /** Called after a trip has been acted on, with what was done and the per-session records. */
  onTrip?: (trip: Trip, sessions: Session[], outcome: TripOutcome) => void;
  /** Turn off file watching (tests that only feed snapshots). */
  watchFiles?: boolean;
  /** Publish a live view for `agent-fuse top` while someone is looking ('daemon' or 'run'). */
  live?: 'daemon' | 'run';
}

export interface TripOutcome {
  paused: number;
  killed: number;
  records: Map<string, TripRecord>;
}

export class Watcher {
  readonly store = new SeriesStore();
  readonly recorder = new Recorder(this.store);
  readonly engine: Engine;
  private fs?: FsWatcher;
  private clock: Clock;
  private lastReset = 0;
  private lastProcs: ProcInfo[] = [];
  private opts: WatcherOptions;
  private busy = false;
  /** Sessions seen alive in the last tick. */
  liveSessions: Session[] = [];
  /** Snapshots in flight or recently taken, per project folder. */
  private snapping = new Set<string>();
  private lastSnap = new Map<string, number>();
  /** Resolves when every snapshot started so far has finished (tests, shutdown). */
  snapshotsDone: Promise<unknown> = Promise.resolve();

  constructor(opts: WatcherOptions) {
    this.opts = opts;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.engine = new Engine(opts.rules, this.store);
    this.lastReset = resumeMarker.at();
    if (opts.watchFiles !== false) {
      this.fs = new FsWatcher((metric, scope, t, label) => this.recorder.event(metric, scope, t, label), opts.config.ignore, () =>
        this.clock.now(),
      );
    }
  }

  /** One pass of the loop. Overlapping calls are skipped. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.step();
    } finally {
      this.busy = false;
    }
  }

  close(): void {
    this.fs?.close();
    if (this.opts.live) removeLive();
  }

  private listProcs: ProcLister = async () => {
    const snap = await this.opts.sampler();
    return snap.procs ?? this.lastProcs;
  };

  private async step(): Promise<void> {
    const sessions = registry.list().filter(this.opts.owns);
    const snap = await this.opts.sampler();
    const now = this.clock.now();
    if (snap.procs) this.lastProcs = snap.procs;

    const resumed = resumeMarker.at();
    if (resumed > this.lastReset) {
      this.lastReset = resumed;
      this.engine.reset(now);
    }

    const { alive, work } = this.recorder.ingest(
      snap,
      sessions.map(s => ({ id: s.id, pid: s.pid, pidStart: s.pidStart })),
    );

    // Forget hook sessions whose agent has exited. (`run` cleans up its own session.)
    if (snap.procs) {
      for (const s of sessions) {
        if (alive.has(s.id) || s.mode === 'run') continue;
        if (s.pid <= 1 && now - s.lastSeen < 24 * 3_600_000) continue; // unresolved agent: keep for the hook
        registry.remove(s.id);
        pausedList.removeWhere(p => p.session === s.id);
        logEvent({ type: 'session-ended', session: s.id, agent: s.agent });
      }
    }

    const live = sessions.filter(s => alive.has(s.id));
    this.liveSessions = live;
    // "An agent is running": a `run` command, a hook session that used a tool recently, or one
    // whose tool commands are still running (a long build). Standing helpers such as MCP
    // servers do not count, or every open session would stay active forever.
    const active = live.filter(
      s => !s.tripped && (s.mode === 'run' || now - s.lastSeen < this.opts.config.activeWindow || (work.get(s.id)?.length ?? 0) > 0),
    );

    this.fs?.update({
      sessions: new Map(active.map(s => [s.id, s.cwd])),
      protectedRoots: active.length ? this.opts.config.protectedRoots : [],
    });

    const trips = this.engine.evaluate(now, { active: active.map(s => s.id), labels: this.recorder.appNames });
    for (const trip of trips) await this.act(trip, live);

    if (this.opts.live && liveWanted()) {
      const activeIds = new Set(active.map(s => s.id));
      writeLive({
        at: Date.now(),
        pid: process.pid,
        kind: this.opts.live,
        rules: this.opts.rules.filter(r => r.enabled).length,
        paused: pausedList.read().length,
        heat: this.engine.heat(now, this.recorder.appNames),
        sessions: live.map(s => ({
          id: s.id,
          agent: s.agent,
          cwd: s.cwd,
          mode: s.mode,
          active: activeIds.has(s.id),
          tripped: registry.get(s.id)?.tripped?.rule ?? s.tripped?.rule,
          work: work.get(s.id)?.length ?? 0,
          lastSeen: s.lastSeen,
        })),
      });
    }
    this.store.prune(now);

    // Optional periodic snapshots of active projects (off by default).
    const every = this.opts.config.snapshots?.every ?? 0;
    if (every > 0) {
      for (const s of active) {
        if (now - (this.lastSnap.get(s.cwd) ?? 0) < every) continue;
        this.lastSnap.set(s.cwd, now);
        this.snapshot(s, 'periodic');
      }
    }
  }

  /** Take a git snapshot of a session's project in the background. Never blocks the watch loop. */
  private snapshot(s: Session, label: string, onDone?: (r: Awaited<ReturnType<typeof gitSnapshot>>) => void): void {
    if (this.snapping.has(s.cwd)) return;
    this.snapping.add(s.cwd);
    const run = gitSnapshot(s.cwd, { label, note: `session ${s.id}`, exclude: this.opts.config.snapshots?.exclude })
      .then(r => {
        if (!('skipped' in r) && !r.reused) logEvent({ type: 'snapshot', session: s.id, label, repo: r.repo, ref: r.ref, files: r.files, partial: r.partial });
        onDone?.(r);
      })
      .catch(() => {})
      .finally(() => this.snapping.delete(s.cwd));
    this.snapshotsDone = Promise.all([this.snapshotsDone, run]);
  }

  /** The trip record for one session: what tripped, plus the likely cause and where files changed. */
  private recordFor(trip: Trip, s: Session | undefined, procs: ProcInfo[]): TripRecord {
    const rule = trip.rule;
    const record: TripRecord = { rule: rule.id, message: trip.message, at: trip.at, actions: rule.actions };
    const span = Math.max(rule.detect.window, rule.detect.for ?? 0);
    try {
      if (s) {
        const culprit = findCulprit({
          calls: toolLog.read(s.id),
          tripAt: trip.at,
          lookbackMs: span + 60_000,
          metric: rule.detect.metric,
          procs,
          root: s.pid,
          hints: rule.when.descendantExec,
        });
        if (culprit) record.culprit = culprit;
      }
      if (rule.detect.metric.startsWith('fs.')) {
        const labels = this.store
          .eventsSince(rule.detect.metric, trip.scope, trip.at - span)
          .map(e => e.label)
          .filter((l): l is string => !!l);
        if (labels.length) record.files = summarizeFiles(labels);
      }
    } catch {
      // attribution is best effort; the trip itself must go through
    }
    return record;
  }

  private async act(trip: Trip, live: Session[]): Promise<void> {
    const targets = live.filter(s => trip.sessions.includes(s.id));
    const actions = trip.rule.actions;
    const procs = this.lastProcs;
    const records = new Map(targets.map(s => [s.id, this.recordFor(trip, s, procs)]));
    const shared = targets.length ? undefined : this.recordFor(trip, undefined, procs);
    const control = { listProcs: this.listProcs, signal: this.opts.signal, protect: this.opts.protect };

    let paused = 0;
    let killed = 0;
    if (actions.includes('pause') || actions.includes('kill')) {
      for (const s of targets) registry.trip(s.id, records.get(s.id)!);
    }
    if (actions.includes('kill')) {
      killed = (await killSessions(targets, control)).length;
      for (const s of targets) registry.trip(s.id, records.get(s.id)!); // keep the session blocked until the user says so
    } else if (actions.includes('pause')) {
      paused = (await pauseSessions(targets, trip.rule.id, control)).length;
    }

    // With the work stopped, snapshot each project so it can be recovered.
    if ((actions.includes('pause') || actions.includes('kill')) && this.opts.config.snapshots?.onTrip !== false) {
      for (const s of targets) {
        const at = records.get(s.id)!.at;
        this.snapshot(s, `${trip.rule.id} trip`, r => {
          if ('skipped' in r) return;
          // Attach it to the trip, unless the user has already resumed.
          const cur = registry.get(s.id)?.tripped;
          if (cur && cur.at === at) {
            const { reused: _r, ...info } = r;
            registry.trip(s.id, { ...cur, snapshot: info });
          }
        });
      }
    }

    const anyRecord = records.values().next().value ?? shared;
    logEvent({
      type: 'trip',
      rule: trip.rule.id,
      tripAt: trip.at,
      message: trip.message,
      value: trip.value,
      scope: trip.scope,
      sessions: targets.map(s => ({ id: s.id, agent: s.agent, cwd: s.cwd, culprit: records.get(s.id)?.culprit })),
      files: anyRecord?.files,
      paused,
      killed,
    });

    if (actions.includes('notify')) {
      const verb = actions.includes('kill') ? 'stopped' : actions.includes('pause') ? 'paused' : 'noticed';
      const who = targets.map(s => s.agent).filter((a, i, all) => all.indexOf(a) === i).join(', ') || 'agent';
      const culprit = [...records.values()].find(r => r.culprit)?.culprit;
      const lead = culprit ? ` Likely: ${describeCulprit(culprit, trip.at).slice(0, 80)}.` : '';
      notify(`agent-fuse ${verb} ${who}`, `${trip.message}.${lead} Run: agent-fuse status`);
    }
    this.opts.onTrip?.(trip, targets, { paused, killed, records });
  }
}
