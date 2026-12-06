// Everything agent-fuse keeps on disk lives under ~/.agent-fuse (or $AGENT_FUSE_HOME).
// Files are small JSON documents written atomically, so a crash or power cut leaves
// either the old or the new version, never half of one.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session, ToolCall, TripRecord } from '../core/types.ts';

export function homeDir(): string {
  return process.env.AGENT_FUSE_HOME || path.join(os.homedir(), '.agent-fuse');
}

export const paths = {
  root: () => homeDir(),
  sessions: () => path.join(homeDir(), 'sessions'),
  paused: () => path.join(homeDir(), 'paused.json'),
  events: () => path.join(homeDir(), 'events.log'),
  daemonPid: () => path.join(homeDir(), 'daemon.pid'),
  daemonLog: () => path.join(homeDir(), 'daemon.log'),
  config: () => path.join(homeDir(), 'config.yaml'),
  userRules: () => path.join(homeDir(), 'rules'),
  backups: () => path.join(homeDir(), 'backups'),
  hooksRunning: () => path.join(homeDir(), 'hooks'),
};

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function sessionBase(id: string): string {
  return path.join(paths.sessions(), encodeURIComponent(id));
}

function mtime(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

function touch(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    fs.writeFileSync(file, '');
  }
}

/**
 * Sessions are split over small files so that writers never overwrite each other:
 * `<id>.json` (registration, written by hooks or `run`), `<id>.seen` (touched on each
 * hook event; its mtime is lastSeen) and `<id>.trip.json` (written by the watcher when
 * a rule trips, deleted by resume/kill).
 */
export const registry = {
  get(id: string): Session | undefined {
    const base = sessionBase(id);
    const s = readJson<Session | undefined>(`${base}.json`, undefined);
    if (!s || typeof s.id !== 'string') return undefined;
    const seen = mtime(`${base}.seen`);
    if (seen !== undefined && seen > s.lastSeen) s.lastSeen = seen;
    const trip = readJson<TripRecord | undefined>(`${base}.trip.json`, undefined);
    if (trip) s.tripped = trip;
    else delete s.tripped;
    return s;
  },
  put(s: Session): void {
    const { tripped: _t, ...rest } = s;
    writeJsonAtomic(`${sessionBase(s.id)}.json`, rest);
  },
  touch(id: string): void {
    touch(`${sessionBase(id)}.seen`);
  },
  trip(id: string, record: TripRecord): void {
    writeJsonAtomic(`${sessionBase(id)}.trip.json`, record);
  },
  clearTrip(id: string): void {
    fs.rmSync(`${sessionBase(id)}.trip.json`, { force: true });
  },
  remove(id: string): void {
    const base = sessionBase(id);
    for (const ext of ['.json', '.seen', '.trip.json', '.tools.jsonl']) fs.rmSync(base + ext, { force: true });
  },
  list(): Session[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(paths.sessions()).filter(n => n.endsWith('.json') && !n.endsWith('.trip.json'));
    } catch {
      return [];
    }
    return names
      .map(n => this.get(decodeURIComponent(n.slice(0, -'.json'.length))))
      .filter((s): s is Session => !!s);
  },
};

/**
 * Recent tool calls per session (`<id>.tools.jsonl`), appended by the hook. Entries are
 * already redacted; the file is private to the user (0600) and kept short.
 */
export const toolLog = {
  maxBytes: 128 * 1024,
  keep: 200,
  file(id: string): string {
    return `${sessionBase(id)}.tools.jsonl`;
  },
  append(id: string, call: ToolCall): void {
    const file = this.file(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(call) + '\n', { mode: 0o600 });
    try {
      if (fs.statSync(file).size > this.maxBytes) {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(-this.keep);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600 });
        fs.renameSync(tmp, file);
      }
    } catch {
      // trimming is best effort
    }
  },
  read(id: string, since = 0): ToolCall[] {
    let text = '';
    try {
      text = fs.readFileSync(this.file(id), 'utf8');
    } catch {
      return [];
    }
    const out: ToolCall[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const c = JSON.parse(line) as ToolCall;
        if (typeof c.t === 'number' && c.t >= since) out.push(c);
      } catch {
        // skip a torn line
      }
    }
    return out;
  },
};

/** `agent-fuse resume` touches this file; the watcher resets its baselines when it changes. */
export const resumeMarker = {
  touch(): void {
    touch(path.join(paths.root(), 'resumed'));
  },
  at(): number {
    return mtime(path.join(paths.root(), 'resumed')) ?? 0;
  },
};

/** A process agent-fuse stopped and must remember to continue. */
export interface PausedProc {
  pid: number;
  start: number;
  comm: string;
  session: string;
  rule: string;
  at: number;
}

export const pausedList = {
  read(): PausedProc[] {
    return readJson<PausedProc[]>(paths.paused(), []);
  },
  write(list: PausedProc[]): void {
    writeJsonAtomic(paths.paused(), list);
  },
  add(items: PausedProc[]): void {
    const keep = this.read().filter(p => !items.some(i => i.pid === p.pid));
    this.write([...keep, ...items]);
  },
  removeWhere(pred: (p: PausedProc) => boolean): PausedProc[] {
    const all = this.read();
    const removed = all.filter(pred);
    this.write(all.filter(p => !pred(p)));
    return removed;
  },
};

/** Append one JSON line to the event log (trips, actions, resumes). */
const EVENTS_MAX_BYTES = 5 * 1024 * 1024;

export function logEvent(event: Record<string, unknown>): void {
  try {
    fs.mkdirSync(paths.root(), { recursive: true });
    const file = paths.events();
    try {
      // Keep the log bounded: the previous 5 MB move to events.1.log.
      if (fs.statSync(file).size > EVENTS_MAX_BYTES) fs.renameSync(file, path.join(paths.root(), 'events.1.log'));
    } catch {
      // no log yet
    }
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  } catch {
    // Logging must never break the guard.
  }
}

/**
 * The newest `limit` events, oldest first. A damaged line is skipped, not fatal.
 * With `rotated`, the previous log (events.1.log) is read too.
 */
export function readEvents(limit = 50, rotated = false): Record<string, unknown>[] {
  let text = '';
  for (const file of rotated ? [path.join(paths.root(), 'events.1.log'), paths.events()] : [paths.events()]) {
    try {
      text += fs.readFileSync(file, 'utf8') + '\n';
    } catch {
      // not there
    }
  }
  const out: Record<string, unknown>[] = [];
  for (const l of text.trim().split('\n').slice(-limit)) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l) as Record<string, unknown>);
    } catch {
      // torn or damaged line
    }
  }
  return out;
}
