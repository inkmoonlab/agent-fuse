import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDuration, parseQuantity, formatBytes } from '../src/core/units.ts';
import { parseRule, applyOverride, RuleError } from '../src/core/rules.ts';
import { SeriesStore } from '../src/core/series.ts';
import { Engine } from '../src/core/engine.ts';
import { Recorder } from '../src/core/recorder.ts';
import type { ProcInfo } from '../src/core/types.ts';

const baseRule = {
  id: 'test-rule',
  title: 'Test',
  detect: { metric: 'windows.count', agg: 'rise', window: '10s', gte: 5 },
  action: ['pause', 'notify'],
  message: '{app} +{value} in {window}',
};

test('units: durations and sizes', () => {
  assert.equal(parseDuration('10s'), 10_000);
  assert.equal(parseDuration('2m'), 120_000);
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration(250), 250);
  assert.throws(() => parseDuration('10 parsecs'));
  assert.equal(parseQuantity('2GB'), 2e9);
  assert.equal(parseQuantity('1GiB'), 1024 ** 3);
  assert.equal(parseQuantity(42), 42);
  assert.throws(() => parseQuantity('3 bananas'));
  assert.equal(formatBytes(1.5e9), '1.5 GB');
});

test('rules: a valid rule parses with defaults', () => {
  const r = parseRule(baseRule);
  assert.equal(r.detect.window, 10_000);
  assert.equal(r.when.sessionActive, true);
  assert.equal(r.cooldown, 60_000);
  assert.equal(r.enabled, true);
});

test('rules: helpful errors for common mistakes', () => {
  const bad = (patch: object, re: RegExp) =>
    assert.throws(() => parseRule({ ...baseRule, ...patch }), (e: unknown) => e instanceof RuleError && re.test((e as Error).message));
  bad({ id: 'Bad_ID' }, /kebab-case/);
  bad({ detect: { ...baseRule.detect, metric: 'nope' } }, /detect.metric must be one of/);
  bad({ detect: { ...baseRule.detect, agg: 'count' } }, /is a gauge/);
  bad({ detect: { metric: 'fs.deleted', agg: 'rise', window: '1s', gte: 1 } }, /event stream/);
  bad({ detect: { metric: 'windows.count', agg: 'rise', gte: 1 } }, /window is required/);
  bad({ detect: { ...baseRule.detect, gte: undefined } }, /needs "gte" or "lte"/);
  bad({ action: ['explode'] }, /unknown action/);
  bad({ colour: 'red' }, /unknown field "colour"/);
  bad({ detect: { ...baseRule.detect, windw: '1s' } }, /unknown field "windw"/);
});

test('rules: config overrides change thresholds and actions', () => {
  const r = applyOverride(parseRule(baseRule), { gte: 50, action: ['notify'], enabled: false });
  assert.equal(r.detect.gte, 50);
  assert.deepEqual(r.actions, ['notify']);
  assert.equal(r.enabled, false);
  assert.throws(() => applyOverride(parseRule(baseRule), { metric: 'x' }), /unknown field/);
});

test('engine: rise trips once, then respects cooldown and reset', () => {
  const store = new SeriesStore();
  const engine = new Engine([parseRule(baseRule)], store);
  store.gauge('windows.count', 'Finder', 0, 1);
  assert.equal(engine.evaluate(0, { active: ['s1'] }).length, 0);
  store.gauge('windows.count', 'Finder', 5000, 9);
  const trips = engine.evaluate(5000, { active: ['s1'] });
  assert.equal(trips.length, 1);
  assert.equal(trips[0]!.message, 'Finder +8 in 10s');
  assert.deepEqual(trips[0]!.sessions, ['s1']);
  // Still above threshold, but within cooldown.
  store.gauge('windows.count', 'Finder', 6000, 20);
  assert.equal(engine.evaluate(6000, { active: ['s1'] }).length, 0);
  // After a reset (user resumed), old samples no longer count.
  engine.reset(7000);
  store.gauge('windows.count', 'Finder', 8000, 21);
  assert.equal(engine.evaluate(8000, { active: ['s1'] }).length, 0);
});

test('engine: stale gauges are ignored', () => {
  const store = new SeriesStore();
  const rule = parseRule({ ...baseRule, detect: { metric: 'disk.free', agg: 'last', lte: '2GB' } });
  const engine = new Engine([rule], store);
  store.gauge('disk.free', '*', 0, 1e9);
  assert.equal(engine.evaluate(60_000, { active: ['s1'] }).length, 0);
  assert.equal(engine.evaluate(1000, { active: ['s1'] }).length, 1);
});

test('engine: session-scoped metrics ignore dead sessions', () => {
  const store = new SeriesStore();
  const rule = parseRule({ ...baseRule, detect: { metric: 'procs.descendants', agg: 'last', gte: 10 } });
  const engine = new Engine([rule], store);
  store.gauge('procs.descendants', 's1', 0, 50);
  assert.equal(engine.evaluate(0, { active: ['s2'] }).length, 0);
  assert.equal(engine.evaluate(0, { active: ['s1'] }).length, 1);
});

const proc = (pid: number, ppid: number, comm: string, cpuNs?: number): ProcInfo => ({ pid, ppid, comm, start: 1000 + pid, cpuNs });

test('recorder: counts descendants, spawns, execs and CPU', () => {
  const store = new SeriesStore();
  const rec = new Recorder(store);
  const watched = [{ id: 's1', pid: 10, pidStart: 1010 }];
  const base = [proc(1, 0, 'launchd'), proc(10, 1, 'claude'), proc(11, 10, '/bin/zsh', 0), proc(99, 1, 'Finder')];

  const r1 = rec.ingest({ t: 0, procs: base, windows: { Finder: 1 }, diskFree: 5e10 }, watched);
  assert.ok(r1.alive.has('s1'));
  assert.equal(r1.tree.get('s1')!.length, 1);
  assert.equal(store.eventsSince('procs.spawned', 's1', -Infinity).length, 0, 'first sample is the baseline');

  const r2 = rec.ingest(
    { t: 1000, procs: [...base.slice(0, 2), proc(11, 10, '/bin/zsh', 5e8), proc(12, 11, '/usr/bin/open'), proc(99, 1, 'Finder')], windows: {} },
    watched,
  );
  assert.equal(r2.tree.get('s1')!.length, 2);
  assert.equal(store.eventsSince('procs.spawned', 's1', 0).length, 1);
  assert.deepEqual(store.eventsSince('procs.exec', 's1', 0).map(e => e.label), ['open']);
  assert.equal(Math.round(store.points('procs.cpu', 's1').at(-1)!.v), 50);
  assert.equal(store.points('windows.count', 'Finder').at(-1)!.v, 0, 'apps that vanish drop to zero');
  assert.equal(store.points('disk.free', '*').length, 1);

  const r3 = rec.ingest({ t: 2000, procs: [proc(1, 0, 'launchd')] }, watched);
  assert.equal(r3.alive.has('s1'), false, 'session ends when its root exits');
});

test('recorder: a reused pid does not count as the same session', () => {
  const rec = new Recorder(new SeriesStore());
  const r = rec.ingest({ t: 0, procs: [{ pid: 10, ppid: 1, comm: 'other', start: 5000 }] }, [{ id: 's1', pid: 10, pidStart: 1010 }]);
  assert.equal(r.alive.has('s1'), false);
});

test('engine: after a trip, a rule re-arms only once its condition clears', () => {
  const store = new SeriesStore();
  const rule = parseRule({ ...baseRule, detect: { metric: 'procs.descendants', agg: 'last', gte: 10 }, cooldown: '1s' });
  const engine = new Engine([rule], store);
  const at = (t: number, v: number) => {
    store.gauge('procs.descendants', 's1', t, v);
    return engine.evaluate(t, { active: ['s1'] }).length;
  };
  assert.equal(at(0, 20), 1);
  engine.reset(500); // the user resumed
  assert.equal(at(5000, 20), 0, 'still high after resume: no instant re-trip');
  assert.equal(at(6000, 5), 0, 'cleared: re-armed');
  assert.equal(at(7000, 30), 1, 'high again: trips again');
});

test('engine: a reset with no fresh samples does not re-arm a tripped rule', () => {
  const store = new SeriesStore();
  const rule = parseRule({ ...baseRule, detect: { metric: 'procs.descendants', agg: 'last', gte: 10 }, cooldown: '1s' });
  const engine = new Engine([rule], store);
  store.gauge('procs.descendants', 's1', 0, 25);
  assert.equal(engine.evaluate(0, { active: ['s1'] }).length, 1);
  store.gauge('procs.descendants', 's1', 900, 25); // sampled just before the reset
  engine.reset(1000);
  assert.equal(engine.evaluate(1000, { active: ['s1'] }).length, 0, 'no data since reset: unknown, stays disarmed');
  store.gauge('procs.descendants', 's1', 2000, 25);
  assert.equal(engine.evaluate(2000, { active: ['s1'] }).length, 0, 'still high: still disarmed');
});

test('recorder: sessions without a real root pid are never alive', () => {
  const rec = new Recorder(new SeriesStore());
  const r = rec.ingest({ t: 0, procs: [{ pid: 1, ppid: 0, comm: 'launchd', start: 1 }, { pid: 5, ppid: 1, comm: 'x', start: 5 }] }, [
    { id: 'zero', pid: 0 },
    { id: 'one', pid: 1 },
  ]);
  assert.equal(r.alive.size, 0);
});
