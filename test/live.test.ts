// `agent-fuse top`: rule heat from the engine (read-only), a live view written only while
// someone looks, the rendering, and the one-shot command without a daemon.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/core/engine.ts';
import { parseRule } from '../src/core/rules.ts';
import { SeriesStore } from '../src/core/series.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

test('heat shows how close each rule is, hottest scope first, without tripping anything', () => {
  const store = new SeriesStore();
  const flood = parseRule({ id: 'flood', title: 'Flood', detect: { metric: 'windows.count', agg: 'rise', window: '10s', gte: 20 }, action: ['notify'], message: 'x' });
  const disk = parseRule({ id: 'disk', title: 'Disk', detect: { metric: 'disk.free', agg: 'last', lte: '10GB', for: '30s' }, action: ['notify'], message: 'x' });
  const idle = parseRule({ id: 'idle', title: 'Idle', detect: { metric: 'procs.descendants', agg: 'last', gte: 10 }, action: ['notify'], message: 'x' });
  const engine = new Engine([flood, disk, idle], store);
  const t = 1_000_000;
  store.gauge('windows.count', 'com.apple.finder', t - 5000, 2);
  store.gauge('windows.count', 'com.apple.finder', t, 12);
  store.gauge('windows.count', 'com.apple.Preview', t - 5000, 1);
  store.gauge('windows.count', 'com.apple.Preview', t, 3);
  store.gauge('disk.free', '*', t, 40e9);

  const heat = engine.heat(t, { 'com.apple.finder': 'Finder' });
  assert.deepEqual(
    heat.map(h => [h.rule, h.label, h.value, Math.round(h.ratio * 100)]),
    [
      ['flood', 'Finder', 10, 50],
      ['disk', 'machine', 40e9, 25],
    ],
    'idle has no data, so it is not listed; disk shows before its `for` has held',
  );
  assert.equal(engine.evaluate(t, { active: ['s'] }).length, 0, 'nothing tripped');
  assert.ok(heat.every(h => h.armed));
});

test('the watcher writes a live view only while someone looks, and removes it on close', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-live-'));
  const prev = process.env.AGENT_FUSE_HOME;
  process.env.AGENT_FUSE_HOME = home;
  try {
    const { Watcher } = await import('../src/watcher.ts');
    const { defaultConfig } = await import('../src/config.ts');
    const { loadRulesFromDir } = await import('../src/core/rules.ts');
    const { registry } = await import('../src/state/store.ts');
    const { live, readLive, wantLive } = await import('../src/live.ts');
    const procs = [{ pid: 9300, ppid: 1, comm: 'claude', start: 1000 }];
    const now = Date.now();
    registry.put({ id: 'claude:live', agent: 'claude', mode: 'hook', pid: 9300, pidStart: 1000, cwd: home, startedAt: now, lastSeen: now });
    const watcher = new Watcher({
      sampler: async () => ({ t: Date.now(), windows: { 'com.apple.finder': 3 }, procs }),
      rules: loadRulesFromDir(path.join(ROOT, 'rules')).rules,
      config: { ...defaultConfig(), protectedRoots: [] },
      owns: () => true,
      watchFiles: false,
      live: 'daemon',
      signal: () => {},
    });
    await watcher.tick();
    assert.equal(fs.existsSync(live.file()), false, 'nobody looking: nothing written');
    wantLive();
    await watcher.tick();
    const [view] = readLive();
    assert.equal(view?.kind, 'daemon');
    assert.equal(view?.sessions[0]?.id, 'claude:live');
    assert.equal(view?.sessions[0]?.active, true);
    assert.ok(view!.heat.some(h => h.rule === 'window-flood'));
    watcher.close();
    assert.equal(fs.existsSync(live.file()), false);
    registry.remove('claude:live');
  } finally {
    if (prev === undefined) delete process.env.AGENT_FUSE_HOME;
    else process.env.AGENT_FUSE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the view renders sessions and heat bars, and stale or dead views are ignored', async () => {
  const { renderTop, readLive, live } = await import('../src/live.ts');
  const now = Date.parse('2026-12-06T12:00:00Z');
  const text = renderTop(
    [
      {
        at: now,
        pid: 1,
        kind: 'daemon',
        rules: 4,
        paused: 2,
        sessions: [
          { id: 'claude:abcdef123456', agent: 'claude', cwd: '/Users/x/proj', mode: 'hook', active: true, work: 2, lastSeen: now - 3000 },
          { id: 'codex:zz', agent: 'codex', cwd: '/Users/x/other', mode: 'hook', active: false, tripped: 'mass-delete', work: 0, lastSeen: now - 120_000 },
        ],
        heat: [
          { rule: 'window-flood', title: 'W', metric: 'windows.count', scope: 'f', label: 'Finder', value: 9, threshold: 10, ratio: 0.9, armed: false },
          { rule: 'spawn-storm', title: 'S', metric: 'procs.spawns', scope: 'claude:abcdef123456', label: 'claude:abcdef123456', value: 3, threshold: 300, ratio: 0.01, armed: true },
        ],
      },
    ],
    { now, width: 100, home: '/Users/x' },
  );
  assert.match(text, /daemon 1 · 4 rules/);
  assert.match(text, /SESSIONS \(2\) · 2 processes paused/);
  assert.match(text, /claude\s+abcdef12 active · 2 cmds\s+~\/proj\s+3s ago/);
  assert.match(text, /codex\s+zz\s+PAUSED mass-delete\s+~\/other\s+2m ago/);
  assert.match(text, /window-flood\s+█{18}░{2}\s+90%\s+Finder: 9 \/ 10 \(waiting to clear\)/);
  assert.match(text, /spawn-storm\s+░{20}\s+1%\s+claude abcdef12: 3 \/ 300/);
  assert.match(text, /2 more rules with nothing measured yet/);
  assert.doesNotMatch(text, /\x1b\[/, 'no colour unless asked');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-live-read-'));
  const prev = process.env.AGENT_FUSE_HOME;
  process.env.AGENT_FUSE_HOME = home;
  try {
    fs.mkdirSync(live.dir());
    const base = { kind: 'run', rules: 1, paused: 0, sessions: [], heat: [] };
    fs.writeFileSync(live.file(process.pid), JSON.stringify({ ...base, at: Date.now(), pid: process.pid }));
    fs.writeFileSync(live.file(99_999_999), JSON.stringify({ ...base, at: Date.now(), pid: 99_999_999 }));
    fs.writeFileSync(live.file(process.ppid), JSON.stringify({ ...base, at: Date.now() - 60_000, pid: process.ppid }));
    fs.writeFileSync(path.join(live.dir(), '7.json'), '{broken');
    assert.deepEqual(readLive().map(v => v.pid), [process.pid]);
  } finally {
    if (prev === undefined) delete process.env.AGENT_FUSE_HOME;
    else process.env.AGENT_FUSE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('top --once without a daemon lists the registered sessions and says why there is no heat', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-top-'));
  try {
    fs.mkdirSync(path.join(home, 'sessions'));
    const s = { id: 'claude:T1', agent: 'claude', mode: 'hook', pid: 1, cwd: home, startedAt: 0, lastSeen: Date.now() };
    fs.writeFileSync(path.join(home, 'sessions', `${encodeURIComponent(s.id)}.json`), JSON.stringify(s));
    const r = spawnSync(process.execPath, [CLI, 'top', '--once'], { env: { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /daemon not running/);
    assert.match(r.stdout, /claude\s+T1\s+—/);
    assert.ok(fs.existsSync(path.join(home, 'live.want')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
