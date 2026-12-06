// `agent-fuse report`: turn one trip into a Markdown incident report someone can read, paste
// into an issue or share. Paths are shortened to `~`, secrets are masked, and the report
// carries no user or machine names. It still says what the agent ran, so the reader is
// asked to look it over before sharing.

import os from 'node:os';
import { describeCulprit } from './core/culprit.ts';
import { redact } from './core/redact.ts';
import { shortId } from './live.ts';
import type { Culprit, FileSummary, Rule } from './core/types.ts';
import { readEvents, registry, toolLog } from './state/store.ts';
import { VERSION } from './version.ts';

type Ev = Record<string, unknown>;

export interface TripEvent {
  at: string;
  /** When the rule fired (ms); `at` is when it was logged, a little later. */
  tripAt?: number;
  rule: string;
  message: string;
  value?: number;
  scope?: string;
  sessions: { id: string; agent: string; cwd: string; culprit?: Culprit }[];
  files?: FileSummary;
  paused?: number;
  killed?: number;
}

/** Trips in the event log, oldest first. */
export function listTrips(events: Ev[] = readEvents(100_000, true)): TripEvent[] {
  return events.filter(e => e.type === 'trip' && typeof e.rule === 'string' && Array.isArray(e.sessions)) as unknown as TripEvent[];
}

/** One line per trip, newest first, numbered the way `agent-fuse report <n>` counts. */
export function tripIndex(events?: Ev[], home = os.homedir()): string[] {
  const trips = listTrips(events);
  return trips
    .map((t, i) => {
      const n = trips.length - i;
      const who = t.sessions.map(s => s.agent).join(', ') || 'no session';
      return `${String(n).padStart(3)}  ${time(t.at)}  ${t.rule.padEnd(18)} ${who}  ${redact(t.message, home).slice(0, 80)}`;
    })
    .reverse();
}

function time(iso: string | number): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('sv-SE', { hour12: false });
}

function code(s: string): string {
  const fence = s.includes('`') ? '``' : '`';
  return `${fence}${s.replace(/\n/g, ' ')}${fence}`;
}

export interface ReportOptions {
  /** Which trip: 1 = the latest (default), 2 = the one before … */
  nth?: number;
  rules?: Rule[];
  events?: Ev[];
  home?: string;
}

export function buildReport(opts: ReportOptions = {}): string | undefined {
  const home = opts.home ?? os.homedir();
  const events = opts.events ?? readEvents(100_000, true);
  const trips = listTrips(events);
  const trip = trips[trips.length - (opts.nth ?? 1)];
  if (!trip) return undefined;
  const r = (s: string) => redact(s, home);
  const at = typeof trip.tripAt === 'number' ? trip.tripAt : Date.parse(trip.at);
  const rule = opts.rules?.find(x => x.id === trip.rule);
  // What came after the trip was logged (the watcher's own kill is logged before it).
  const after = events.slice(events.indexOf(trip as unknown as Ev) + 1);

  const lines: string[] = [];
  lines.push(`# agent-fuse incident: ${trip.rule}`, '');
  lines.push(`**${r(trip.message)}**`, '');
  lines.push(`- When: ${time(trip.at)}`);
  lines.push(`- Rule: \`${trip.rule}\`${rule ? ` — ${rule.title}` : ''}`);
  if (rule?.description) lines.push(`- Why it matters: ${rule.description.trim()}`);
  const did: string[] = [];
  if (trip.paused) did.push(`paused ${trip.paused} process${trip.paused === 1 ? '' : 'es'}`);
  if (trip.killed) did.push(`stopped ${trip.killed} process${trip.killed === 1 ? '' : 'es'}`);
  if (!did.length) did.push('notified the user');
  lines.push(`- agent-fuse: ${did.join(', ')}`);

  for (const s of trip.sessions) {
    lines.push('', `## ${s.agent} ${shortId(s.id)} in ${code(r(s.cwd))}`, '');
    if (s.culprit) lines.push(`- Likely cause (${s.culprit.how === 'process' ? 'its processes grew' : 'last fitting command'}): ${code(r(describeCulprit(s.culprit, at)))}`);
    else lines.push('- Likely cause: not identified');
    const snap = after.find(e => e.type === 'snapshot' && e.session === s.id && Date.parse(String(e.at)) - at < 5 * 60_000);
    const current = registry.get(s.id)?.tripped;
    const ref = (snap?.ref as string | undefined) ?? (current?.at === at ? current.snapshot?.ref : undefined);
    if (ref) lines.push(`- Snapshot of the project: \`${ref}\` (restore with \`agent-fuse snapshots\`)`);
    const outcome = after.find(
      e =>
        ((e.type === 'resume' || e.type === 'kill') && Array.isArray(e.sessions) && (e.sessions as string[]).includes(s.id)) ||
        (e.type === 'session-ended' && e.session === s.id),
    );
    const then = { resume: 'resumed by the user', kill: 'stopped by the user', 'session-ended': 'the session ended' } as Record<string, string>;
    if (outcome) lines.push(`- Then: ${then[String(outcome.type)]} at ${time(String(outcome.at))}`);
    else if (current?.at === at) lines.push(`- Then: still ${trip.killed ? 'blocked' : 'paused'} (\`agent-fuse resume\` or \`agent-fuse kill\`)`);

    const calls = toolLog.read(s.id, at - 5 * 60_000).filter(c => c.t <= at + 5_000);
    if (calls.length) {
      lines.push('', 'Tool calls in the five minutes before:', '', '| time | tool | input |', '|---|---|---|');
      for (const c of calls.slice(-25)) {
        const rel = Math.round((c.t - at) / 1000);
        lines.push(`| ${rel <= 0 ? rel : `+${rel}`}s | ${c.tool} | ${code(r(c.input)).replace(/\|/g, '\\|')} |`);
      }
    }
  }

  if (trip.files) {
    lines.push('', '## Files', '', `${trip.files.total} file events. Where:`, '');
    for (const f of trip.files.folders) lines.push(`- ${code(r(f.dir))}: ${f.n}`);
    if (trip.files.examples.length) lines.push('', 'Examples:', '', ...trip.files.examples.map(e => `- ${code(r(e))}`));
  }

  lines.push(
    '',
    '---',
    `agent-fuse ${VERSION} · ${process.platform} ${os.release()} · node ${process.versions.node}`,
    '',
    '_Home folder paths are shortened to `~` and secrets are masked, but this report still shows commands the agent ran. Read it before sharing._',
  );
  return lines.join('\n') + '\n';
}
