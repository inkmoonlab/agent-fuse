// The background daemon guarding a hook-registered "agent" (a test-owned sh tree).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

const stat = (pid: number) => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return 'gone';
  }
};
const killGroup = (pid?: number) => {
  try {
    if (pid) process.kill(-pid, 'SIGKILL');
  } catch {
    // gone
  }
};
async function waitFor<T>(fn: () => T | undefined, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('timed out');
}

test('daemon pauses the agent children, leaves the agent running, and resume continues them', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-daemon-'));
  fs.writeFileSync(path.join(home, 'config.yaml'), 'interval: 250ms\nprotected_roots: []\nrules:\n  process-explosion: { gte: 8 }\n');
  const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_NOTIFY: '1' };
  // The "agent": waits for a go file, then starts 10 sleeps.
  const go = path.join(home, 'go');
  const agent = spawn('sh', ['-c', `while [ ! -f "${go}" ]; do sleep 0.1; done; i=0; while [ $i -lt 10 ]; do sleep 20 & i=$((i+1)); done; wait`], {
    stdio: 'ignore',
    detached: true,
  });
  let daemon: ReturnType<typeof spawn> | undefined;
  try {
    const now = Date.now();
    fs.mkdirSync(path.join(home, 'sessions'));
    fs.writeFileSync(
      path.join(home, 'sessions', `${encodeURIComponent('claude:d1')}.json`),
      JSON.stringify({ id: 'claude:d1', agent: 'claude', mode: 'hook', pid: agent.pid, cwd: home, startedAt: now, lastSeen: now }),
    );
    daemon = spawn(process.execPath, [CLI, 'daemon'], { env, stdio: 'ignore', detached: true });
    await waitFor(() => (fs.existsSync(path.join(home, 'daemon.pid')) ? true : undefined), 10_000);
    fs.writeFileSync(go, '');

    const events = () =>
      fs.existsSync(path.join(home, 'events.log'))
        ? fs.readFileSync(path.join(home, 'events.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
        : [];
    const trip = await waitFor(() => events().find(e => e.type === 'trip'), 30_000);
    assert.equal(trip.rule, 'process-explosion');
    const paused = JSON.parse(fs.readFileSync(path.join(home, 'paused.json'), 'utf8')) as { pid: number }[];
    assert.ok(paused.length >= 8);
    for (const p of paused) assert.match(stat(p.pid), /T/);
    assert.doesNotMatch(stat(agent.pid!), /T/, 'the agent process itself is not stopped');
    assert.ok(!paused.some(p => p.pid === agent.pid));

    const out = execFileSync(process.execPath, [CLI, 'resume'], { env, encoding: 'utf8' });
    assert.match(out, /Resumed \d+ process/);
    for (const p of paused) assert.doesNotMatch(stat(p.pid), /T/);

    // No instant re-trip while the count is still high.
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(events().filter(e => e.type === 'trip').length, 1);
  } finally {
    killGroup(agent.pid);
    if (daemon?.pid) {
      try {
        process.kill(daemon.pid, 'SIGTERM');
      } catch {
        // gone
      }
      await new Promise(r => setTimeout(r, 500));
      killGroup(daemon.pid);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('restart stops the daemon and starts a new one', { timeout: 30_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-restart-'));
  const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_NOTIFY: '1' };
  const pidFile = path.join(home, 'daemon.pid');
  const daemonPid = () => (fs.existsSync(pidFile) ? (JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { pid: number }).pid : undefined);
  const first = spawn(process.execPath, [CLI, 'daemon'], { env, stdio: 'ignore', detached: true });
  let second: number | undefined;
  try {
    await waitFor(() => daemonPid(), 10_000);
    // Async, so this process can reap the old daemon (its child here) while restart waits for it.
    const out = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [CLI, 'restart'], { env, encoding: 'utf8' }, (err, stdout, stderr) => (err ? reject(new Error(stderr || String(err))) : resolve(stdout))),
    );
    second = daemonPid();
    assert.match(out, /Daemon restarted \(pid \d+\)/);
    assert.ok(second && second !== first.pid, 'a new daemon runs');
    assert.equal(stat(first.pid!), 'gone', 'the old daemon exited');
  } finally {
    for (const pid of [first.pid, second]) killGroup(pid);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
