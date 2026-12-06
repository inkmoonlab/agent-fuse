import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseClock, parseHelperLine, parsePs } from '../src/probes/sampler.ts';
import { classify, FsWatcher, isIgnored, watchRoots, DEFAULT_IGNORE } from '../src/probes/fswatch.ts';
import { ancestry, resolveAgentRoot } from '../src/adapters/pid.ts';
import type { ProcInfo } from '../src/core/types.ts';

test('parseClock reads BSD ps times', () => {
  assert.equal(parseClock('00:05'), 5);
  assert.equal(parseClock('01:02:03'), 3723);
  assert.equal(parseClock('2-00:00:01'), 172801);
  assert.equal(parseClock('0:00.50'), 0.5);
});

test('parsePs handles macOS paths with spaces and Linux seconds', () => {
  const mac = parsePs('  101     1   501   01:00   0:02.00 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n', 1000, false);
  assert.deepEqual(mac[0], { pid: 101, ppid: 1, uid: 501, comm: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', start: 940, cpuNs: 2e9 });
  const linux = parsePs('  7  1  1000  30  4 bash\n', 1000, true);
  assert.equal(linux[0]!.start, 970);
  assert.equal(linux[0]!.cpuNs, 4e9);
});

test('parseHelperLine maps helper JSON to a snapshot', () => {
  const snap = parseHelperLine(
    JSON.stringify({ t: 5, windows: { 'com.apple.finder': 2 }, apps: { 'com.apple.finder': 'Finder' }, procs: [[10, 1, 'claude', 100.5, 501, 7], [11, 10, 'zsh', 101, 501, null]] }),
  );
  assert.equal(snap.windows!['com.apple.finder'], 2);
  assert.equal(snap.apps!['com.apple.finder'], 'Finder');
  assert.deepEqual(snap.procs![0], { pid: 10, ppid: 1, comm: 'claude', start: 100.5, uid: 501, cpuNs: 7 });
  assert.equal(snap.procs![1]!.cpuNs, undefined);
});

test('file events: classification, ignores and roots', () => {
  const home = '/Users/me';
  const targets = { sessions: new Map([['s1', '/Users/me/Documents/app'], ['s2', '/Users/me/Documents/app/sub']]), protectedRoots: ['/Users/me/Documents'] };
  assert.deepEqual(classify('/Users/me/Documents/app/sub/x.ts', targets), { scope: 's2', inSession: true });
  assert.deepEqual(classify('/Users/me/Documents/app/y.ts', targets), { scope: 's1', inSession: true });
  assert.deepEqual(classify('/Users/me/Documents/other/z', targets), { scope: '*', inSession: false });
  assert.equal(classify('/tmp/elsewhere', targets), undefined);
  assert.ok(isIgnored('/a/node_modules/b/c.js', DEFAULT_IGNORE));
  assert.ok(!isIgnored('/a/src/c.js', DEFAULT_IGNORE));
  // Build output, including the dist-<name> folders of multi-config builds (a vite build that
  // emptied dist-nexus/ tripped mass-delete in real use).
  for (const f of ['/a/dist-nexus/town.html', '/a/dist_web/x.js', '/a/out/index.html', '/a/coverage/lcov.info', '/a/.svelte-kit/x']) {
    assert.ok(isIgnored(f, DEFAULT_IGNORE), f);
  }
  // Look-alikes that are source, not output.
  for (const f of ['/a/src/dist.ts', '/a/distance/x.ts', '/a/distribution/y.md', '/a/builder/z.ts']) {
    assert.ok(!isIgnored(f, DEFAULT_IGNORE), f);
  }
  // A user's own pattern.
  assert.ok(isIgnored('/a/gen-api/x.ts', [...DEFAULT_IGNORE, 'gen-*']));
  assert.deepEqual(watchRoots({ sessions: new Map([['s', '/work/x'], ['h', home]]), protectedRoots: ['/Users/me/Documents'] }, home).sort(), ['/Users/me/Documents', '/work/x']);
});

test('FsWatcher reports deletes in the session folder and writes outside it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-fs-'));
  try {
    const project = path.join(dir, 'project');
    const other = path.join(dir, 'other');
    fs.mkdirSync(project);
    fs.mkdirSync(other);
    const seen: string[] = [];
    const w = new FsWatcher((metric, scope) => seen.push(`${metric}:${scope}`), DEFAULT_IGNORE, () => Date.now());
    // Do not start real watchers here; feed events directly.
    (w as unknown as { targets: unknown }).targets = { sessions: new Map([['s1', project]]), protectedRoots: [dir] };
    fs.writeFileSync(path.join(project, 'a.txt'), 'x');
    w.onChange('rename', path.join(project, 'a.txt')); // created inside the session: not counted
    fs.rmSync(path.join(project, 'a.txt'));
    w.onChange('rename', path.join(project, 'a.txt')); // deleted
    fs.writeFileSync(path.join(other, 'b.txt'), 'x');
    w.onChange('change', path.join(other, 'b.txt')); // outside write
    w.onChange('rename', path.join(project, 'node_modules', 'x.js')); // ignored
    w.onChange('rename', path.join(project, 'dist-nexus', 'admin.html')); // build output: ignored
    assert.deepEqual(seen, ['fs.deleted:s1', 'fs.outside_write:*']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const p = (pid: number, ppid: number, comm: string): ProcInfo => ({ pid, ppid, comm, start: pid });

test('resolveAgentRoot: Claude desktop chain picks the agent, never the app', () => {
  const procs = [
    p(85695, 1, '/Applications/Claude.app/Contents/MacOS/Claude'),
    p(35711, 85695, '/Applications/Claude.app/Contents/Helpers/disclaimer'),
    p(35712, 35711, '/Users/me/Library/Application Support/Claude/claude-code/2.1/x/claude.app/Contents/MacOS/claude'),
    p(500, 35712, '/bin/sh'),
    p(501, 500, 'node'),
  ];
  const chain = ancestry(procs, 501).slice(1);
  assert.equal(resolveAgentRoot(chain)?.pid, 35712);
});

test('resolveAgentRoot: terminal, tmux and unknown chains', () => {
  // codex in a terminal
  let procs = [p(1, 0, 'launchd'), p(2, 1, '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'), p(3, 2, 'login'), p(4, 3, '-zsh'), p(5, 4, 'codex'), p(6, 5, 'sh'), p(7, 6, 'node')];
  assert.equal(resolveAgentRoot(ancestry(procs, 7).slice(1))?.pid, 5);
  // gemini runs as `node` under tmux: take the first non-shell, never tmux itself
  procs = [p(1, 0, 'launchd'), p(2, 1, 'tmux: server'), p(3, 2, 'zsh'), p(4, 3, 'node'), p(5, 4, 'bash'), p(6, 5, 'node')];
  assert.equal(resolveAgentRoot(ancestry(procs, 6).slice(1))?.pid, 4);
  // hook started straight from a shell in a terminal: nothing safe to pause
  procs = [p(1, 0, 'launchd'), p(2, 1, '/Applications/iTerm.app/Contents/MacOS/iTerm2'), p(3, 2, 'zsh'), p(4, 3, 'node')];
  assert.equal(resolveAgentRoot(ancestry(procs, 4).slice(1)), undefined);
});
