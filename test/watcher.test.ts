// The flagship scenario through the real Watcher: window counts rise (injected, no real
// windows are opened) while a hook-registered agent runs; its children get paused.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-watcher-'));
process.env.AGENT_FUSE_HOME = home;
process.env.AGENT_FUSE_NO_NOTIFY = '1';

const { Watcher } = await import('../src/watcher.ts');
const { defaultConfig } = await import('../src/config.ts');
const { loadRulesFromDir } = await import('../src/core/rules.ts');
const { samplePs } = await import('../src/probes/sampler.ts');
const { registry, pausedList, toolLog } = await import('../src/state/store.ts');
const { descendants } = await import('../src/core/tree.ts');

const RULES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rules');
const stat = (pid: number) => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return 'gone';
  }
};

test('a Finder window flood pauses the agent children and blocks the session', async () => {
  const agent = spawn('sh', ['-c', 'sleep 30 & sleep 30 & wait'], { stdio: 'ignore', detached: true });
  try {
    let procs = await samplePs();
    for (let i = 0; i < 50 && descendants(procs, agent.pid!).length < 2; i++) {
      await new Promise(r => setTimeout(r, 50));
      procs = await samplePs();
    }
    const root = procs.find(p => p.pid === agent.pid)!;
    const now = Date.now();
    registry.put({ id: 'claude:w1', agent: 'claude', mode: 'hook', pid: agent.pid!, pidStart: root.start, cwd: home, startedAt: now, lastSeen: now });

    const rules = loadRulesFromDir(RULES).rules.filter(r => r.id === 'window-flood');
    let finder = 1;
    const sampler = async () => ({ t: Date.now(), windows: { 'com.apple.finder': finder }, apps: { 'com.apple.finder': 'Finder' }, procs: await samplePs() });
    const trips: string[] = [];
    const watcher = new Watcher({
      sampler,
      rules,
      config: { ...defaultConfig(), protectedRoots: [] },
      owns: () => true,
      watchFiles: false,
      onTrip: t => trips.push(t.message),
    });
    await watcher.tick();
    finder = 41;
    await watcher.tick();

    assert.deepEqual(trips, ['Finder opened 40 windows in 30s while an agent was running']);
    const s = registry.get('claude:w1')!;
    assert.equal(s.tripped?.rule, 'window-flood', 'the session is blocked for the hook');
    const paused = pausedList.read();
    assert.equal(paused.length, 2);
    for (const p of paused) assert.match(stat(p.pid), /T/);
    assert.doesNotMatch(stat(agent.pid!), /T/);
    watcher.close();
  } finally {
    try {
      process.kill(-agent.pid!, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

test('an idle session with only MCP servers is not "running"; one with a shell command is', async () => {
  // Synthetic process table and a fake signal: nothing real is stopped.
  const p = (pid: number, ppid: number, comm: string) => ({ pid, ppid, comm, start: 1000 });
  const procs = [
    p(5000, 1, '/Applications/x/claude'), // idle agent with MCP servers
    p(5001, 5000, '/opt/homebrew/opt/node@24/bin/node'),
    p(5002, 5000, 'npm exec firebase-tools@latest mcp'),
    p(5003, 5002, 'node'),
    p(6000, 1, '/Applications/x/claude'), // idle agent whose long build is still running
    p(6001, 6000, '/bin/zsh'),
    p(6002, 6001, 'make'),
    p(6003, 6000, 'node'), // its MCP server
  ];
  const old = Date.now() - 3_600_000;
  for (const [id, pid] of [['claude:mcp-only', 5000], ['claude:building', 6000]] as const) {
    registry.put({ id, agent: 'claude', mode: 'hook', pid, pidStart: 1000, cwd: home, startedAt: old, lastSeen: old });
  }
  const rules = loadRulesFromDir(RULES).rules.filter(r => r.id === 'window-flood');
  let finder = 1;
  const sampler = async () => ({ t: Date.now(), windows: { 'com.apple.finder': finder }, procs });
  const signalled: number[] = [];
  const tripped: string[][] = [];
  const watcher = new Watcher({
    sampler,
    rules,
    config: { ...defaultConfig(), protectedRoots: [] },
    owns: s => s.id === 'claude:mcp-only' || s.id === 'claude:building',
    watchFiles: false,
    signal: pid => signalled.push(pid),
    onTrip: (_t, sessions) => tripped.push(sessions.map(s => s.id)),
  });
  await watcher.tick();
  finder = 41;
  await watcher.tick();
  watcher.close();

  assert.deepEqual(tripped, [['claude:building']], 'only the session with a running command counts');
  assert.deepEqual(signalled.sort(), [6001, 6002, 6003], 'pause stops the building session only');
  assert.equal(registry.get('claude:mcp-only')?.tripped, undefined);
  for (const id of ['claude:mcp-only', 'claude:building']) registry.remove(id);
  pausedList.removeWhere(() => true);
});

test('with only idle MCP-server sessions, a window flood trips nothing', async () => {
  const p = (pid: number, ppid: number, comm: string) => ({ pid, ppid, comm, start: 1000 });
  const procs = [p(7000, 1, 'claude'), p(7001, 7000, 'node'), p(7002, 7000, 'npm exec xcodebuildmcp@latest mcp')];
  const old = Date.now() - 3_600_000;
  registry.put({ id: 'claude:idle', agent: 'claude', mode: 'hook', pid: 7000, pidStart: 1000, cwd: home, startedAt: old, lastSeen: old });
  let finder = 1;
  const trips: string[] = [];
  const watcher = new Watcher({
    sampler: async () => ({ t: Date.now(), windows: { 'com.apple.finder': finder }, procs }),
    rules: loadRulesFromDir(RULES).rules.filter(r => r.id === 'window-flood'),
    config: { ...defaultConfig(), protectedRoots: [] },
    owns: s => s.id === 'claude:idle',
    watchFiles: false,
    signal: () => assert.fail('nothing may be signalled'),
    onTrip: t => trips.push(t.rule.id),
  });
  await watcher.tick();
  finder = 60;
  await watcher.tick();
  watcher.close();
  assert.deepEqual(trips, []);
  registry.remove('claude:idle');
});

test('a trip records the likely culprit from the tool log and where files changed', async () => {
  const p = (pid: number, ppid: number, comm: string) => ({ pid, ppid, comm, start: 1000 });
  const procs = [p(8000, 1, 'claude'), p(8001, 8000, 'node')];
  const now = Date.now();
  registry.put({ id: 'claude:cause', agent: 'claude', mode: 'hook', pid: 8000, pidStart: 1000, cwd: home, startedAt: now, lastSeen: now });
  toolLog.append('claude:cause', { t: now - 5000, tool: 'Bash', kind: 'cmd', input: 'ls' });
  toolLog.append('claude:cause', { t: now - 2000, tool: 'Bash', kind: 'cmd', input: 'open ~/Pictures/*.png' });
  let finder = 1;
  const watcher = new Watcher({
    sampler: async () => ({ t: Date.now(), windows: { 'com.apple.finder': finder }, procs }),
    rules: loadRulesFromDir(RULES).rules.filter(r => r.id === 'window-flood'),
    config: { ...defaultConfig(), protectedRoots: [] },
    owns: s => s.id === 'claude:cause',
    watchFiles: false,
    signal: () => {},
  });
  await watcher.tick();
  finder = 40;
  await watcher.tick();
  watcher.close();
  const t = registry.get('claude:cause')?.tripped;
  assert.equal(t?.culprit?.input, 'open ~/Pictures/*.png');
  assert.equal(t?.culprit?.how, 'recent');
  registry.remove('claude:cause');
  pausedList.removeWhere(() => true);
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
