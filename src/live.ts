// The live view behind `agent-fuse top`.
//
// Watchers (the daemon, and each `agent-fuse run`) write what they see to live/<pid>.json,
// but only while someone is looking: `top` touches live.want every second, and a watcher
// writes only while that file is fresh. Nobody watching costs one stat per tick.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatValue, type Heat } from './core/engine.ts';
import { redact } from './core/redact.ts';
import { paths, readJson, writeJsonAtomic } from './state/store.ts';

/** A watcher writes while live.want is younger than this. */
const WANT_MS = 10_000;
/** A view older than this is from a watcher that stopped. */
export const STALE_VIEW_MS = 5_000;

export interface LiveSession {
  id: string;
  agent: string;
  cwd: string;
  mode: string;
  active: boolean;
  /** Rule that paused or blocked it. */
  tripped?: string;
  /** Tool commands still running under it. */
  work: number;
  lastSeen: number;
}

export interface LiveView {
  at: number;
  pid: number;
  /** 'daemon', or 'run' for `agent-fuse run`. */
  kind: string;
  rules: number;
  sessions: LiveSession[];
  heat: Heat[];
  paused: number;
}

export const live = {
  dir: () => path.join(paths.root(), 'live'),
  wantFile: () => path.join(paths.root(), 'live.want'),
  file: (pid = process.pid) => path.join(paths.root(), 'live', `${pid}.json`),
};

/** Someone runs `agent-fuse top`. */
export function liveWanted(now = Date.now()): boolean {
  try {
    return now - fs.statSync(live.wantFile()).mtimeMs < WANT_MS;
  } catch {
    return false;
  }
}

export function wantLive(): void {
  try {
    fs.mkdirSync(paths.root(), { recursive: true });
    const now = new Date();
    try {
      fs.utimesSync(live.wantFile(), now, now);
    } catch {
      fs.writeFileSync(live.wantFile(), '');
    }
  } catch {
    // the view just stays empty
  }
}

export function writeLive(view: LiveView): void {
  try {
    writeJsonAtomic(live.file(view.pid), view);
  } catch {
    // never break the watch loop
  }
}

export function removeLive(pid = process.pid): void {
  fs.rmSync(live.file(pid), { force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Fresh views from running watchers, daemon first. */
export function readLive(now = Date.now()): LiveView[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(live.dir()).filter(n => /^\d+\.json$/.test(n));
  } catch {
    return [];
  }
  const views: LiveView[] = [];
  for (const n of names) {
    const v = readJson<LiveView | undefined>(path.join(live.dir(), n), undefined);
    if (!v || typeof v.at !== 'number' || !Array.isArray(v.sessions) || !Array.isArray(v.heat)) continue;
    if (now - v.at > STALE_VIEW_MS || !alive(v.pid)) continue;
    views.push(v);
  }
  return views.sort((a, b) => (a.kind === 'daemon' ? -1 : b.kind === 'daemon' ? 1 : a.pid - b.pid));
}

// ---- rendering ---------------------------------------------------------------------------

export interface RenderOptions {
  now?: number;
  width?: number;
  color?: boolean;
  home?: string;
  /** Shown when no watcher is running: sessions from the registry. */
  fallbackSessions?: LiveSession[];
  /** The daemon runs but has not written a view yet. */
  daemonPid?: number;
  footer?: string;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function fit(s: string, n: number): string {
  if (n <= 1) return '';
  return s.length <= n ? s.padEnd(n) : `…${s.slice(s.length - n + 1)}`;
}

/** "claude:abcdef12-…" -> "abcdef12"; ids without an agent prefix ("run-40736") stay whole. */
export function shortId(id: string): string {
  const i = id.indexOf(':');
  return i >= 0 ? id.slice(i + 1, i + 9) : id;
}

export function renderTop(views: LiveView[], o: RenderOptions = {}): string {
  const now = o.now ?? Date.now();
  const width = Math.max(60, Math.min(o.width ?? 100, 160));
  const home = o.home ?? os.homedir();
  const paint = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const out: string[] = [];
  const daemon = views.find(v => v.kind === 'daemon');
  const stamp = new Date(now).toLocaleTimeString('sv-SE', { hour12: false });
  const who = daemon
    ? `daemon ${daemon.pid} · ${daemon.rules} rules`
    : o.daemonPid
      ? `daemon ${o.daemonPid} · waiting for its first view`
      : 'daemon not running';
  const runs = views.filter(v => v.kind !== 'daemon').length;
  out.push(paint('1', `agent-fuse top · ${stamp} · ${who}${runs ? ` · ${runs} run` : ''}`));
  if (!daemon && !o.daemonPid) out.push(paint('2', 'The daemon starts with the next agent tool call; rule heat needs it.'));

  const sessions = views.length ? views.flatMap(v => v.sessions) : (o.fallbackSessions ?? []);
  const paused = views.reduce((n, v) => Math.max(n, v.paused), 0);
  out.push('', paint('1', `SESSIONS (${sessions.length})${paused ? ` · ${paused} processes paused` : ''}`));
  if (!sessions.length) out.push('  none');
  for (const s of sessions) {
    const state = s.tripped
      ? paint('1;31', fit(`PAUSED ${s.tripped}`, 22))
      : !views.length
        ? paint('2', fit('—', 22)) // nobody is watching, so active/idle is unknown
        : s.active
          ? paint('32', fit(`active${s.work ? ` · ${s.work} cmd${s.work === 1 ? '' : 's'}` : ''}`, 22))
          : paint('2', fit('idle', 22));
    const tail = `  ${ago(now - s.lastSeen)}`;
    const room = width - (2 + 7 + 1 + 9 + 22 + 1 + tail.length);
    out.push(`  ${fit(s.agent, 7)} ${fit(shortId(s.id), 9)}${state} ${fit(redact(s.cwd, home), room)}${tail}`);
  }

  const heat = daemon?.heat ?? views[0]?.heat ?? [];
  if (views.length) {
    out.push('', paint('1', 'RULES (how close each is to tripping)'));
    const bar = 20;
    for (const h of heat) {
      const filled = Math.max(0, Math.min(bar, Math.round(h.ratio * bar)));
      const tone = h.ratio >= 0.8 ? '31' : h.ratio >= 0.5 ? '33' : '32';
      const pct = `${String(Math.min(999, Math.round(h.ratio * 100))).padStart(3)}%`;
      const owner = sessions.find(s => s.id === h.scope);
      const where = owner ? `${owner.agent} ${shortId(owner.id)}: ` : h.ratio === 0 ? '' : `${h.label}: `;
      const detail = `${where}${formatValue(h.metric, h.value)} / ${formatValue(h.metric, h.threshold)}${h.armed ? '' : ' (waiting to clear)'}`;
      const room = width - (2 + 18 + 1 + bar + 1 + 4 + 2);
      out.push(`  ${fit(h.rule, 18)} ${paint(tone, '█'.repeat(filled))}${paint('2', '░'.repeat(bar - filled))} ${pct}  ${fit(redact(detail, home), room).trimEnd()}`);
    }
    const quiet = (daemon?.rules ?? 0) - heat.length;
    if (quiet > 0) out.push(paint('2', `  ${quiet} more rule${quiet === 1 ? '' : 's'} with nothing measured yet`));
  }
  if (o.footer) out.push('', paint('2', o.footer));
  return out.map(l => l.trimEnd()).join('\n') + '\n';
}
