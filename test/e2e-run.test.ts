// End to end: `agent-fuse run` a script that misbehaves, check the fuse trips,
// pauses it, and that `agent-fuse kill` / `resume` work. Everything happens in a
// temporary folder with a temporary AGENT_FUSE_HOME and lowered thresholds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function setup(config: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-e2e-'));
  const home = path.join(dir, 'state');
  const work = path.join(dir, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(home, 'config.yaml'), config);
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_NOTIFY: '1' };
  // On GitHub's own CI, run would otherwise write these tests' trips into the real job summary.
  for (const k of ['GITHUB_ACTIONS', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY']) delete env[k];
  return { dir, home, work, env };
}

function events(home: string): Record<string, unknown>[] {
  try {
    return fs.readFileSync(path.join(home, 'events.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor<T>(fn: () => T | undefined, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('timed out');
}

function stat(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return 'gone';
  }
}

/** `agent-fuse run` is started as its own process group so cleanup can kill everything it started. */
function startRun(env: NodeJS.ProcessEnv, cwd: string, script: string, stdio: 'ignore' | 'pipe') {
  return spawn(process.execPath, [CLI, 'run', '--', 'sh', '-c', script], { env, cwd, stdio: ['ignore', 'ignore', stdio], detached: true });
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function fuse(env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], { env, cwd, encoding: 'utf8' });
}

test('mass delete in the project trips the fuse and pauses the command; kill ends it', { timeout: 60_000 }, async () => {
  const { dir, home, work, env } = setup(
    ['interval: 250ms', 'rules:', '  mass-delete: { gte: 100, window: 10s }', ''].join('\n'),
  );
  // Create 150 files, delete them, then idle (so there is something to pause).
  const script = 'mkdir junk && i=0; while [ $i -lt 150 ]; do echo x > junk/f$i; i=$((i+1)); done; sleep 1; rm -rf junk; sleep 30';
  const run = startRun(env, work, script, 'pipe');
  let stderr = '';
  run.stderr!.on('data', d => (stderr += d));
  try {
    const trip = await waitFor(() => events(home).find(e => e.type === 'trip'), 30_000);
    assert.equal(trip.rule, 'mass-delete');
    assert.ok((trip.paused as number) >= 1, 'something was paused');
    const sessionId = (trip.sessions as { id: string }[])[0]!.id;
    const pid = Number(sessionId.replace('run-', ''));
    assert.match(stat(pid), /T/, 'the command is stopped');
    await waitFor(() => (stderr.includes('paused') ? true : undefined), 5000);

    const status = fuse({ ...env, HOME: fs.realpathSync(dir) }, work, 'status');
    assert.match(status, /PAUSED/);
    assert.match(status, /\]  ~\/work$/m, 'the home folder is shown as ~');

    fuse(env, work, 'kill', sessionId);
    const code = await new Promise<number | null>(r => run.on('exit', c => r(c)));
    assert.notEqual(code, 0);
    assert.equal(fs.readdirSync(path.join(home, 'sessions')).length, 0, 'the run session is cleaned up');
  } finally {
    killGroup(run.pid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('too many child processes trips the fuse; resume lets the command finish', { timeout: 60_000 }, async () => {
  const { dir, home, work, env } = setup(['interval: 250ms', 'rules:', '  process-explosion: { gte: 20 }', ''].join('\n'));
  // 25 sleeps at once (well under the 50-process cap for tests), then exit 0 once they end.
  const script = 'i=0; while [ $i -lt 25 ]; do sleep 3 & i=$((i+1)); done; wait; exit 0';
  const run = startRun(env, work, script, 'ignore');
  try {
    const trip = await waitFor(() => events(home).find(e => e.type === 'trip'), 30_000);
    assert.equal(trip.rule, 'process-explosion');
    const sessionId = (trip.sessions as { id: string }[])[0]!.id;
    fuse(env, work, 'resume', sessionId);
    const code = await new Promise<number | null>(r => run.on('exit', c => r(c)));
    assert.equal(code, 0, 'after resume the command completes normally');
    assert.ok(events(home).some(e => e.type === 'resume'));
  } finally {
    killGroup(run.pid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a well-behaved command runs untouched and keeps its exit code', { timeout: 30_000 }, async () => {
  const { dir, home, work, env } = setup('interval: 250ms\n');
  try {
    const out = execFileSync(process.execPath, [CLI, 'run', '--', 'sh', '-c', 'echo hello; exit 3'], { env, cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    assert.fail(`expected exit 3, got output ${out}`);
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    assert.equal(err.status, 3);
    assert.match(String(err.stdout), /hello/);
    assert.equal(events(home).filter(ev => ev.type === 'trip').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
