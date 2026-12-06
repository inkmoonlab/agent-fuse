// Pause/resume/kill against a real, tiny process tree that this test creates.
// Nothing outside the test's own `sh` tree is ever signalled.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fuseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-state-'));
process.env.AGENT_FUSE_HOME = fuseHome;
process.env.AGENT_FUSE_NO_NOTIFY = '1';

const { pauseSessions, resumeSessions, killSessions } = await import('../src/actions/control.ts');
const { samplePs } = await import('../src/probes/sampler.ts');
const { pausedList, registry } = await import('../src/state/store.ts');
const { descendants } = await import('../src/core/tree.ts');
type Session = import('../src/core/types.ts').Session;

/** Each test tree runs in its own process group; SIGKILL the group (works on stopped processes too). */
function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function state(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return 'gone';
  }
}

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

test('pause stops only the agent children (hook mode), resume continues them, kill ends them', async () => {
  // "agent" = sh that starts 3 sleeps and waits.
  const agent = spawn('sh', ['-c', 'sleep 30 & sleep 30 & sleep 30 & wait'], { stdio: 'ignore', detached: true });
  try {
    await waitFor(async () => descendants(await samplePs(), agent.pid!).length === 3);
    const session: Session = { id: 'test:1', agent: 'claude', mode: 'hook', pid: agent.pid!, cwd: '/tmp', startedAt: 0, lastSeen: 0 };
    registry.put(session);
    registry.trip(session.id, { rule: 'test', message: 'test', at: Date.now(), actions: ['pause'] });

    const paused = await pauseSessions([session], 'test', { listProcs: samplePs });
    assert.equal(paused.length, 3);
    for (const p of paused) assert.match(state(p.pid), /T/, `child ${p.pid} is stopped`);
    assert.doesNotMatch(state(agent.pid!), /T/, 'the agent itself keeps running in hook mode');
    assert.equal(pausedList.read().length, 3, 'stopped processes are remembered on disk');

    const resumed = await resumeSessions([session.id], { listProcs: samplePs });
    assert.equal(resumed.length, 3);
    for (const p of resumed) assert.doesNotMatch(state(p.pid), /T/);
    assert.equal(pausedList.read().length, 0);
    assert.equal(registry.get(session.id)!.tripped, undefined, 'resume clears the trip');

    const killed = await killSessions([session], { listProcs: samplePs });
    assert.equal(killed.length, 3);
    await waitFor(() => paused.every(p => state(p.pid) === 'gone' || /Z/.test(state(p.pid))));
  } finally {
    killGroup(agent.pid);
  }
});

test('run mode pauses the command itself too, and a reused pid is never resumed', async () => {
  const cmd = spawn('sh', ['-c', 'sleep 30 & wait'], { stdio: 'ignore', detached: true });
  try {
    await waitFor(async () => descendants(await samplePs(), cmd.pid!).length === 1);
    const me = (await samplePs()).find(p => p.pid === cmd.pid)!;
    const session: Session = { id: `run-${cmd.pid}`, agent: 'run', mode: 'run', pid: cmd.pid!, pidStart: me.start, cwd: '/tmp', startedAt: 0, lastSeen: 0 };
    registry.put(session);
    const paused = await pauseSessions([session], 'test', { listProcs: samplePs });
    assert.equal(paused.length, 2);
    assert.match(state(cmd.pid!), /T/);

    // Pretend the remembered start time belongs to another process: resume must skip it.
    pausedList.write(pausedList.read().map(p => ({ ...p, start: p.start - 1000 })));
    const sent: number[] = [];
    await resumeSessions([session.id], { listProcs: samplePs, signal: pid => sent.push(pid) });
    assert.deepEqual(sent, []);
  } finally {
    killGroup(cmd.pid);
  }
});

test.after(() => fs.rmSync(fuseHome, { recursive: true, force: true }));

test('a session with no resolved agent (pid 0) or a reused pid targets nothing', async () => {
  const procs = await samplePs();
  const { sessionTargets } = await import('../src/actions/control.ts');
  const unresolved: Session = { id: 'x:0', agent: 'claude', mode: 'hook', pid: 0, cwd: '/tmp', startedAt: 0, lastSeen: 0 };
  assert.deepEqual(sessionTargets(unresolved, procs, new Set()), [], 'pid 0 must never mean "every process"');
  assert.deepEqual(sessionTargets({ ...unresolved, pid: 1 }, procs, new Set()), [], 'nor launchd/init');
  const me = procs.find(p => p.pid === process.pid)!;
  const reused: Session = { ...unresolved, id: 'x:r', pid: process.pid, pidStart: me.start - 3600 };
  assert.deepEqual(sessionTargets(reused, procs, new Set()), [], 'a pid now owned by another process is skipped');
  const sent: number[] = [];
  await killSessions([unresolved, reused], { listProcs: samplePs, signal: pid => sent.push(pid) });
  await pauseSessions([unresolved, reused], 'test', { listProcs: samplePs, signal: pid => sent.push(pid) });
  assert.deepEqual(sent, []);
});
