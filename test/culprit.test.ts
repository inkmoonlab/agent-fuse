// Culprit attribution, the tool-call log and redaction.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCulprit, summarizeFiles } from '../src/core/culprit.ts';
import { redact } from '../src/core/redact.ts';
import { toolCallOf } from '../src/hook.ts';
import type { ToolCall } from '../src/core/types.ts';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
const p = (pid: number, ppid: number, comm: string, start: number) => ({ pid, ppid, comm, start });
const cmd = (t: number, input: string): ToolCall => ({ t, tool: 'Bash', kind: 'cmd', input });

test('redaction masks secrets and shortens the home folder', () => {
  const home = '/Users/me';
  assert.equal(redact('export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456', home), 'export OPENAI_API_KEY=***');
  assert.equal(redact('curl -H "Authorization: Bearer abc.def" x', home), 'curl -H "Authorization: ***" x');
  assert.equal(redact('git clone https://me:hunter2@github.com/a/b', home), 'git clone https://***@github.com/a/b');
  assert.equal(redact('mysql --password s3cret db', home), 'mysql --password *** db');
  assert.equal(redact('gh auth login --with-token ghp_abcdefghijklmnopqrstuvwxyz0123', home), 'gh auth login --with-token ***');
  assert.equal(redact('rm -rf /Users/me/Documents/some/long/path/to/a/project/build', home), 'rm -rf ~/Documents/some/long/path/to/a/project/build');
});

test('the process tree points at the tool call whose shell grew', () => {
  const procs = [
    p(100, 1, 'claude', 900),
    p(101, 100, '/bin/zsh', 1000),
    ...Array.from({ length: 30 }, (_, i) => p(200 + i, 101, 'sleep', 1001)),
    p(102, 100, '/bin/zsh', 1010),
    p(300, 102, 'cat', 1010),
    p(103, 100, 'node', 905), // MCP server, not a tool call
  ];
  const calls = [cmd(990_000, 'ls'), cmd(999_600, 'for i in $(seq 30); do sleep 60 & done'), cmd(1_009_900, 'cat README.md')];
  const c = findCulprit({ calls, tripAt: 1_020_000, lookbackMs: 70_000, metric: 'procs.descendants', procs, root: 100 });
  assert.equal(c?.input, 'for i in $(seq 30); do sleep 60 & done');
  assert.equal(c?.how, 'process');
});

test('without a live tree, the last fitting recent call is the lead', () => {
  const calls = [cmd(1_000, 'ls'), cmd(5_000, 'open ~/Downloads/*.png'), cmd(9_000, 'npm test')];
  const w = findCulprit({ calls, tripAt: 10_000, lookbackMs: 30_000, metric: 'windows.count' });
  assert.equal(w?.input, 'open ~/Downloads/*.png');
  assert.equal(w?.how, 'recent');
  const d = findCulprit({ calls: [...calls, cmd(9_500, 'find . -name "*.tmp" -delete')], tripAt: 10_000, lookbackMs: 30_000, metric: 'fs.deleted' });
  assert.equal(d?.input, 'find . -name "*.tmp" -delete');
  const any = findCulprit({ calls, tripAt: 10_000, lookbackMs: 30_000, metric: 'procs.cpu' });
  assert.equal(any?.input, 'npm test');
  assert.equal(findCulprit({ calls, tripAt: 100_000, lookbackMs: 30_000, metric: 'windows.count' }), undefined, 'too old');
  assert.equal(findCulprit({ calls: [], tripAt: 10_000, lookbackMs: 30_000, metric: 'windows.count' }), undefined);
});

test('file summaries group by project folder', () => {
  const home = '/Users/me';
  const paths = [
    ...Array.from({ length: 6 }, (_, i) => `/Users/me/Documents/tools/app/src/f${i}.ts`),
    '/Users/me/Desktop/x.png',
  ];
  const s = summarizeFiles(paths, home);
  assert.equal(s.total, 7);
  assert.deepEqual(s.folders[0], { dir: '~/Documents/tools/app', n: 6 });
  assert.equal(s.examples.length, 5);
  assert.ok(s.examples.every(e => e.startsWith('~/')));
});

test('tool calls are summarized and redacted for the log', () => {
  const ev = (input: Record<string, unknown>, tool = 'Bash') => ({ sessionId: 's', cwd: '/', event: 'PreToolUse', tool, input });
  assert.deepEqual(toolCallOf(ev({ command: 'TOKEN=abc123 npm publish' }), 5), { t: 5, tool: 'Bash', kind: 'cmd', input: 'TOKEN=*** npm publish' });
  assert.equal(toolCallOf(ev({ command: ['bash', '-lc', 'rm -rf build'] })).input, 'rm -rf build');
  assert.equal(toolCallOf(ev({ file_path: path.join(os.homedir(), 'a.txt'), content: 'x' }, 'Write')).input, '~/a.txt');
  assert.equal(toolCallOf(ev({ url: 'https://x.com/a?key=1' }, 'WebFetch')).input, 'https://x.com/a');
});

test('the hook appends each tool call to a private log, and a tripped session is told the likely cause', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-toollog-'));
  try {
    const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };
    const payload = { session_id: 'L1', hook_event_name: 'PreToolUse', cwd: home, tool_name: 'Bash', tool_input: { command: 'API_KEY=zzz123 ./deploy.sh' } };
    const r = spawnSync(process.execPath, [CLI, 'hook', 'claude'], { input: JSON.stringify(payload), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const log = path.join(home, 'sessions', `${encodeURIComponent('claude:L1')}.tools.jsonl`);
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].input, 'API_KEY=*** ./deploy.sh');
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);

    fs.writeFileSync(
      path.join(home, 'sessions', `${encodeURIComponent('claude:L1')}.trip.json`),
      JSON.stringify({ rule: 'spawn-storm', message: 'x', at: Date.now(), actions: ['pause'], culprit: { ...lines[0], how: 'process' } }),
    );
    const blocked = spawnSync(process.execPath, [CLI, 'hook', 'claude'], { input: JSON.stringify(payload), env, encoding: 'utf8' });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /Likely cause: your Bash: API_KEY=\*\*\* \.\/deploy\.sh/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
