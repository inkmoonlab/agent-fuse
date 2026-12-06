// Turns probe snapshots into metric series the engine can evaluate.

import { GLOBAL_SCOPE } from './metrics.ts';
import { SeriesStore } from './series.ts';
import { childrenMap, descendants, procKey, progName, sameProcess, workDescendants } from './tree.ts';
import type { ProcInfo, Snapshot } from './types.ts';

export interface WatchedSession {
  id: string;
  pid: number;
  pidStart?: number;
}

interface SessionState {
  t: number;
  /** procKey -> last seen info for each descendant. */
  procs: Map<string, ProcInfo>;
}

export interface IngestResult {
  /** Sessions whose root process is still running (all of them if the probe had no process list). */
  alive: Set<string>;
  /** Descendants of each live session, from this snapshot. */
  tree: Map<string, ProcInfo[]>;
  /** The part of each tree started by tool commands (see workDescendants); excludes MCP servers. */
  work: Map<string, ProcInfo[]>;
}

export class Recorder {
  private sessions = new Map<string, SessionState>();
  private lastWindows = new Map<string, number>();
  /** Display names for window scopes (bundle id -> localized app name). */
  appNames: Record<string, string> = {};

  store: SeriesStore;

  constructor(store: SeriesStore) {
    this.store = store;
  }

  ingest(snap: Snapshot, watched: WatchedSession[]): IngestResult {
    const alive = new Set<string>();
    const tree = new Map<string, ProcInfo[]>();
    const work = new Map<string, ProcInfo[]>();
    const t = snap.t;

    if (snap.windows) this.recordWindows(t, snap.windows);
    if (snap.apps) Object.assign(this.appNames, snap.apps);
    if (snap.diskFree !== undefined) this.store.gauge('disk.free', GLOBAL_SCOPE, t, snap.diskFree);

    if (!snap.procs) {
      for (const s of watched) if (s.pid > 1) alive.add(s.id);
      return { alive, tree, work };
    }

    const byPid = new Map(snap.procs.map(p => [p.pid, p]));
    const children = childrenMap(snap.procs);
    for (const s of watched) {
      if (!Number.isInteger(s.pid) || s.pid <= 1) continue; // unresolved agent: never "alive"
      if (!sameProcess(byPid.get(s.pid), s.pidStart)) continue;
      alive.add(s.id);
      const desc = descendants(snap.procs, s.pid, children);
      tree.set(s.id, desc);
      work.set(s.id, workDescendants(snap.procs, s.pid, children));
      this.recordSession(t, s.id, desc);
    }
    for (const id of this.sessions.keys()) {
      if (!alive.has(id)) this.sessions.delete(id);
    }
    return { alive, tree, work };
  }

  /** Events from asynchronous probes (file watching). */
  event(metric: string, scope: string, t: number, label?: string, n = 1): void {
    this.store.event(metric, scope, t, label, n);
  }

  private recordWindows(t: number, windows: Record<string, number>): void {
    for (const [app, n] of Object.entries(windows)) {
      this.store.gauge('windows.count', app, t, n);
      this.lastWindows.set(app, n);
    }
    for (const app of [...this.lastWindows.keys()]) {
      if (!(app in windows)) {
        this.store.gauge('windows.count', app, t, 0);
        this.lastWindows.delete(app);
      }
    }
  }

  private recordSession(t: number, id: string, desc: ProcInfo[]): void {
    const prev = this.sessions.get(id);
    const now = new Map(desc.map(p => [procKey(p), p]));
    this.store.gauge('procs.descendants', id, t, desc.length);

    if (prev) {
      let cpuDeltaNs = 0;
      let haveCpu = false;
      for (const [key, p] of now) {
        const before = prev.procs.get(key);
        if (!before) {
          this.store.event('procs.spawned', id, t);
          this.store.event('procs.exec', id, t, progName(p.comm));
          continue;
        }
        if (progName(before.comm) !== progName(p.comm)) this.store.event('procs.exec', id, t, progName(p.comm));
        if (p.cpuNs !== undefined && before.cpuNs !== undefined) {
          haveCpu = true;
          cpuDeltaNs += Math.max(0, p.cpuNs - before.cpuNs);
        }
      }
      const dt = t - prev.t;
      if (haveCpu && dt > 0) this.store.gauge('procs.cpu', id, t, (cpuDeltaNs / (dt * 1e6)) * 100);
    }
    this.sessions.set(id, { t, procs: now });
  }
}
