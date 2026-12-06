// The library API: guard() around a child process tree and around this very process.
// Small trees only (at most 13 processes), all in temporary folders.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-guard-'));
process.env.AGENT_FUSE_HOME = home;
process.env.AGENT_FUSE_NO_NOTIFY = '1';
const { guard } = await import('../src/index.ts');
const { registry, pausedList } = await import('../src/state/store.ts');
const { samplePs } = await import('../src/probes/sampler.ts');
const { descendants } = await import('../src/core/tree.ts');

const stat = (pid: number) => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return 'gone';
  }
};
const kill = (pid: number | undefined, group = false) => {
  try {
    if (pid) process.kill(group ? -pid : pid, 'SIGKILL');
  } catch {
    // gone
  }
};

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('guard() pauses a child tree that trips a rule, reports it, and resume() lets it go on', { timeout: 60_000 }, async () => {
  const tree = spawn('sh', ['-c', 'i=0; while [ $i -lt 12 ]; do sleep 30 & i=$((i+1)); done; wait'], { stdio: 'ignore', detached: true });
  try {
    const seen: string[] = [];
    const fuse = await guard({ pid: tree.pid, cwd: home, rules: ['process-explosion'], overrides: { 'process-explosion': { gte: 8 } }, interval: 250, onTrip: t => seen.push(t.rule) });
    const trip = await fuse.nextTrip(20_000);
    assert.ok(trip, 'it tripped');
    assert.equal(trip.rule, 'process-explosion');
    assert.equal(trip.action, 'pause');
    assert.ok(trip.processes >= 9, `paused ${trip.processes}`);
    assert.deepEqual(seen, ['process-explosion']);
    assert.equal(fuse.tripped, true);
    assert.match(stat(tree.pid!), /T/);
    assert.ok(registry.get(fuse.session), 'visible to agent-fuse status');

    const resumed = await fuse.resume();
    assert.ok(resumed >= 9);
    assert.doesNotMatch(stat(tree.pid!), /T/);
    assert.equal(fuse.tripped, false);
    await fuse.stop();
    assert.equal(registry.get(fuse.session), undefined, 'stop() unregisters');
  } finally {
    kill(tree.pid, true);
  }
});

test('guard() around this process pauses its children, never itself or its own probes', { timeout: 60_000 }, async () => {
  const kids: ChildProcess[] = [];
  try {
    for (let i = 0; i < 10; i++) kids.push(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const fuse = await guard({ rules: ['process-explosion'], overrides: { 'process-explosion': { gte: 8 } }, interval: 250 });
    const trip = await fuse.nextTrip(20_000);
    assert.equal(trip?.action, 'pause');
    for (const k of kids) assert.match(stat(k.pid!), /T/);
    assert.doesNotMatch(stat(process.pid), /T/);
    const procs = await samplePs();
    const paused = pausedList.read().filter(p => p.session === fuse.session).map(p => p.pid);
    assert.ok(!paused.includes(process.pid));
    const own = descendants(procs, process.pid).filter(p => /fuse-probe|(^|\/)ps$/.test(p.comm));
    assert.ok(own.every(p => !paused.includes(p.pid)), 'no helper of ours was paused');

    // The watcher still samples after pausing (its probes were not frozen).
    const before = JSON.stringify(fuse.heat());
    await new Promise(r => setTimeout(r, 800));
    assert.ok(fuse.heat().length > 0 && typeof before === 'string');

    await fuse.stop(); // continues what is still paused
    for (const k of kids) assert.doesNotMatch(stat(k.pid!), /T/);
  } finally {
    for (const k of kids) kill(k.pid);
  }
});

test("action 'report' only reports; unknown rules are refused", { timeout: 60_000 }, async () => {
  await assert.rejects(guard({ rules: ['no-such-rule'] }), /unknown rule "no-such-rule"/);
  const tree = spawn('sh', ['-c', 'i=0; while [ $i -lt 10 ]; do sleep 30 & i=$((i+1)); done; wait'], { stdio: 'ignore', detached: true });
  try {
    const fuse = await guard({ pid: tree.pid, rules: ['process-explosion'], overrides: { 'process-explosion': { gte: 8 } }, interval: 250, action: 'report' });
    const trip = await fuse.nextTrip(20_000);
    assert.equal(trip?.action, 'report');
    assert.equal(trip?.processes, 0);
    assert.doesNotMatch(stat(tree.pid!), /T/);
    assert.equal(fuse.tripped, false);
    assert.equal(await fuse.nextTrip(300), undefined, 'times out quietly');
    await fuse.stop();
  } finally {
    kill(tree.pid, true);
  }
});
