// The hook as an agent calls it: JSON on stdin, exit code and stderr back.
// AGENT_FUSE_NO_DAEMON keeps it from starting a background watcher during tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-hook-'));
const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };

function hook(agent: string, payload: unknown) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [CLI, 'hook', agent], { env, input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' });
  return { code: r.status, stderr: r.stderr, ms: Date.now() - started };
}

const sessionFile = (id: string) => path.join(home, 'sessions', `${encodeURIComponent(id)}.json`);

test('SessionStart registers the session; PreToolUse passes while not tripped', () => {
  const r = hook('claude', { hook_event_name: 'SessionStart', session_id: 'abc', cwd: '/tmp/project' });
  assert.equal(r.code, 0);
  const s = JSON.parse(fs.readFileSync(sessionFile('claude:abc'), 'utf8'));
  assert.equal(s.agent, 'claude');
  assert.equal(s.mode, 'hook');
  assert.ok(s.cwd.endsWith('/tmp/project'));
  assert.equal(hook('claude', { hook_event_name: 'PreToolUse', session_id: 'abc', cwd: '/tmp/project', tool_name: 'Bash' }).code, 0);
});

test('a tripped session blocks tool calls with a clear message, and resume unblocks', () => {
  hook('codex', { hook_event_name: 'SessionStart', session_id: 't1', cwd: '/tmp/p' });
  const trip = { rule: 'window-flood', message: 'Finder opened 40 windows in 30s', at: Date.now(), actions: ['pause', 'notify'] };
  fs.writeFileSync(path.join(home, 'sessions', `${encodeURIComponent('codex:t1')}.trip.json`), JSON.stringify(trip));
  const blocked = hook('codex', { hook_event_name: 'PreToolUse', session_id: 't1', cwd: '/tmp/p', tool_name: 'shell' });
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /agent-fuse paused this session: Finder opened 40 windows/);
  assert.match(blocked.stderr, /agent-fuse resume/);
  // SessionStart is never blocked (only tool calls are).
  assert.equal(hook('codex', { hook_event_name: 'SessionStart', session_id: 't1', cwd: '/tmp/p' }).code, 0);
  const r = spawnSync(process.execPath, [CLI, 'resume', 'codex:t1'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(hook('codex', { hook_event_name: 'PreToolUse', session_id: 't1', cwd: '/tmp/p', tool_name: 'shell' }).code, 0);
});

test('bad input and unknown agents fail open', () => {
  assert.equal(hook('claude', 'not json').code, 0);
  assert.equal(hook('claude', { nothing: true }).code, 0);
  assert.equal(hook('someone-else', { hook_event_name: 'PreToolUse', session_id: 'x' }).code, 0);
});

test('the hook is quick', () => {
  // Best of three: other tests run in parallel and can slow a single run down.
  const times = [0, 1, 2].map(() => hook('claude', { hook_event_name: 'PreToolUse', session_id: 'abc', cwd: '/tmp/project' }).ms);
  assert.ok(Math.min(...times) < 1500, `hook took ${times.join(', ')} ms`);
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
