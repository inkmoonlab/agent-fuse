#!/usr/bin/env node
// Run the hook in <cli.js> against every case in test/fixtures/hook-corpus.json and check
// its exit code. Each case gets a fresh temporary AGENT_FUSE_HOME; no daemon is started.
// Used by scripts/safe-build.sh before a new dist/ replaces the one live hooks run, and
// by test/hook-corpus.test.ts against the TypeScript sources.
//
//   node scripts/hook-smoke.mjs dist/cli.js
//
// Cases run a few at a time (each has its own folders); SMOKE_JOBS=1 runs them one by one.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(process.argv[2] ?? path.join(here, '..', 'dist', 'cli.js'));
const fixtures = path.join(here, '..', 'test', 'fixtures');
const corpus = fs
  .readdirSync(fixtures)
  .filter(f => /^hook-corpus.*\.json$/.test(f))
  .flatMap(f => JSON.parse(fs.readFileSync(path.join(fixtures, f), 'utf8')));

const jobs = Math.max(1, Number(process.env.SMOKE_JOBS) || Math.min(4, Math.max(2, os.availableParallelism() - 1)));

/** Run the hook once; resolves with its exit status (null if it had to be killed). */
function runHook(agent, input, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cli, 'hook', agent], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', d => (stderr += d));
    child.stdout.resume();
    child.stdin.on('error', () => {}); // a hook may exit before reading all of stdin
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ status: null, stderr: String(err) });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ status: signal ? null : code, stderr });
    });
    child.stdin.end(input);
  });
}

/** One case: undefined when it passes, else the failure line. */
async function runCase(c) {
  // Shorthand cases: { "bash": "<command>" } or { "tool": "Write", "input": {…} }.
  c.agent ??= 'claude';
  c.payload ??= {
    session_id: 't1',
    hook_event_name: 'PreToolUse',
    cwd: c.cwd ?? '/tmp',
    tool_name: c.tool ?? 'Bash',
    tool_input: c.input ?? { command: c.bash },
  };
  // root/state is agent-fuse's state folder (@STATE@); other files a case needs go under root (@ROOT@).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-smoke-'));
  const home = path.join(root, 'state');
  const fill = text => text.replaceAll('@STATE@', home).replaceAll('@ROOT@', root);
  try {
    fs.mkdirSync(home);
    for (const [file, content] of Object.entries(c.files ?? {})) {
      const f = fill(file);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    }
    const sessions = path.join(home, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const sid = typeof c.payload === 'object' && c.payload ? c.payload.session_id : undefined;
    if (c.tripped && sid) {
      fs.writeFileSync(
        path.join(sessions, encodeURIComponent(`${c.agent}:${sid}`) + '.trip.json'),
        JSON.stringify({ rule: 'window-flood', message: 'smoke test', at: Date.now(), actions: ['pause'] }),
      );
    }
    if (c.daemonPid) fs.writeFileSync(path.join(home, 'daemon.pid'), JSON.stringify({ pid: c.daemonPid, startedAt: Date.now() }));
    const input = fill(typeof c.payload === 'string' ? c.payload : JSON.stringify(c.payload));
    const res = await runHook(c.agent, input, { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' });
    if (res.status === c.expect) {
      if (process.env.SMOKE_VERBOSE) console.log(`ok   ${c.name}`);
      return undefined;
    }
    return `FAIL ${c.name}: exit ${res.status}, expected ${c.expect}${res.stderr ? `\n  stderr: ${res.stderr.trim()}` : ''}`;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const results = new Array(corpus.length);
let next = 0;
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (next < corpus.length) {
      const i = next++;
      results[i] = await runCase(corpus[i]);
    }
  }),
);
const failures = results.filter(Boolean);
for (const f of failures) console.log(f);
const failed = failures.length;
console.log(`hook smoke: ${corpus.length - failed}/${corpus.length} cases passed (${cli})`);
process.exit(failed ? 1 : 0);
