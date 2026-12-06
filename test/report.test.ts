// `agent-fuse report`: one trip as a Markdown incident report, with secrets masked and the
// home folder shortened, the agent's last tool calls, what agent-fuse did and what happened
// after.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

test('a report tells the story of one trip, with secrets masked and paths shortened', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-report-'));
  const prev = process.env.AGENT_FUSE_HOME;
  process.env.AGENT_FUSE_HOME = home;
  try {
    const { buildReport, tripIndex, listTrips } = await import('../src/report.ts');
    const { toolLog } = await import('../src/state/store.ts');
    const userHome = '/Users/someone';
    const tripAt = Date.parse('2026-12-06T10:00:00Z');
    const iso = (ms: number) => new Date(ms).toISOString();
    toolLog.append('claude:A', { t: tripAt - 400_000, tool: 'Bash', kind: 'cmd', input: 'too old to show' });
    toolLog.append('claude:A', { t: tripAt - 30_000, tool: 'Bash', kind: 'cmd', input: 'npm test | tee out.log' });
    toolLog.append('claude:A', { t: tripAt - 12_000, tool: 'Bash', kind: 'cmd', input: `open ${userHome}/Desktop/a b` });
    const culprit = { t: tripAt - 12_000, tool: 'Bash', kind: 'cmd' as const, input: `open ${userHome}/Desktop/a b`, how: 'process' as const };
    const events = [
      { at: iso(tripAt - 60_000), type: 'session-start', session: 'claude:A' },
      { at: iso(tripAt - 50_000), type: 'trip', rule: 'mass-delete', message: 'an older trip', sessions: [] },
      {
        at: iso(tripAt + 300),
        type: 'trip',
        rule: 'window-flood',
        tripAt,
        message: `Finder gained 40 windows; token=sk-ant-abcdefghijklmnopqrstuvwxyz0123456789 in ${userHome}/x`,
        value: 40,
        sessions: [{ id: 'claude:A', agent: 'claude', cwd: `${userHome}/proj`, culprit }],
        paused: 3,
        killed: 0,
      },
      { at: iso(tripAt + 4000), type: 'snapshot', session: 'claude:A', ref: 'refs/agent-fuse/snapshots/20261206-100004-window-flood-trip' },
      { at: iso(tripAt + 90_000), type: 'resume', sessions: ['claude:A'], processes: 3 },
    ];
    const rules = [{ id: 'window-flood', title: 'Window flood', description: 'Apps opening windows faster than a person could.' }] as never;
    const md = buildReport({ events, rules, home: userHome })!;
    assert.match(md, /^# agent-fuse incident: window-flood/);
    assert.match(md, /Rule: `window-flood` — Window flood/);
    assert.match(md, /paused 3 processes/);
    assert.match(md, /## claude A in `~\/proj`/);
    assert.match(md, /Likely cause \(its processes grew\): `Bash: open ~\/Desktop\/a b \(12s before\)`/);
    assert.match(md, /Snapshot of the project: `refs\/agent-fuse\/snapshots\/20261206-100004-window-flood-trip`/);
    assert.match(md, /Then: resumed by the user at/);
    assert.match(md, /\| -30s \| Bash \| `npm test \\| tee out.log` \|/, 'pipes are escaped inside the table');
    assert.doesNotMatch(md, /too old to show/);
    assert.doesNotMatch(md, /someone|sk-ant-abc/, 'no user name, no secret');
    assert.match(md, /Read it before sharing/);

    assert.match(buildReport({ events, nth: 2, home: userHome })!, /incident: mass-delete/);
    assert.equal(buildReport({ events, nth: 3 }), undefined);
    assert.equal(listTrips(events).length, 2);
    const index = tripIndex(events, userHome);
    assert.match(index[0]!, /^\s+1 .*window-flood\s+claude/, 'newest first, numbered like `report <n>`');
    assert.match(index[1]!, /^\s+2 .*mass-delete/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_FUSE_HOME;
    else process.env.AGENT_FUSE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the report command reads the event log (and the rotated one), writes a private file, and explains when there is nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-report-cli-'));
  try {
    const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, 'report', ...args], { env, encoding: 'utf8' });
    const none = run();
    assert.equal(none.status, 1);
    assert.match(none.stderr, /No trips recorded yet/);

    const trip = (rule: string, at: string) => JSON.stringify({ at, type: 'trip', rule, message: `${rule} tripped`, sessions: [], paused: 0, killed: 0 });
    fs.writeFileSync(path.join(home, 'events.1.log'), trip('mass-delete', '2026-12-01T00:00:00Z') + '\n{"torn li\n');
    fs.writeFileSync(path.join(home, 'events.log'), trip('cpu-runaway', '2026-12-02T00:00:00Z') + '\n');
    const out = path.join(home, 'r.md');
    const r = run('2', '--out', out);
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(out, 'utf8'), /incident: mass-delete/);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    assert.match(run().stdout, /incident: cpu-runaway/);
    assert.match(run('--list').stdout, /1 .*cpu-runaway[\s\S]*2 .*mass-delete/);
    assert.equal(run('3').status, 1);
    assert.equal(run('zero').status, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a run session keeps its whole id in the report heading', () => {
  return import('../src/report.ts').then(({ buildReport }) => {
    const at = Date.parse('2026-12-06T10:00:00Z');
    const events = [
      { at: new Date(at).toISOString(), type: 'trip', rule: 'process-explosion', tripAt: at, message: 'The agent has 30 live child processes (limit 20)', value: 30, sessions: [{ id: 'run-40736', agent: 'run', cwd: '/Users/someone/proj' }], paused: 31, killed: 0 },
    ];
    const md = buildReport({ events, home: '/Users/someone' })!;
    assert.match(md, /^## run run-40736 in `~\/proj`$/m);
  });
});
