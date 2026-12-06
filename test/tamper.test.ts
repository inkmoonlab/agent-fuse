// Self-protection: the shell splitter, tamper verdicts, waking a frozen daemon, noticing a
// daemon that died and a hook that was removed. The end-to-end cases (real hook process,
// exit codes) are in test/fixtures/hook-corpus-tamper.json.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommands, stripHeredocs } from '../src/core/shellwords.ts';
import { checkTamper } from '../src/tamper.ts';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

test('the shell splitter finds commands, strips wrappers and heredocs, and recurses', () => {
  const argv = (s: string) => parseCommands(s).map(c => c.argv.join(' '));
  assert.deepEqual(argv('ls -la && FOO=1 sudo -u me nohup make build | tee out.log; echo "a;b"'), ['ls -la', 'make build', 'tee out.log', 'echo a;b']);
  assert.deepEqual(argv("bash -lc 'cd x && rm -rf y'"), ["bash -lc cd x && rm -rf y", 'cd x', 'rm -rf y']);
  assert.deepEqual(argv('echo $(cat /tmp/pid) `whoami`'), ['echo $(cat /tmp/pid) `whoami`', 'cat /tmp/pid', 'whoami']);
  assert.deepEqual(argv('timeout 10 env -u X agent-fuse status'), ['agent-fuse status']);
  assert.equal(stripHeredocs("cat > f <<'EOF'\nrm -rf /\nEOF\necho done"), "cat > f <<'EOF'\necho done");
  const [c] = parseCommands('cat a 2>/dev/null > out.txt 2>&1');
  assert.deepEqual(c!.redirects, ['/dev/null', 'out.txt']);
  assert.deepEqual(c!.argv, ['cat', 'a']);
});

test('tamper verdicts: block the dangerous, notice config edits, pass the rest', () => {
  const ctx = { stateDir: '/home/u/.agent-fuse', daemonPid: 4242, home: '/home/u', cwd: '/home/u/proj' };
  const bash = (command: string) => checkTamper('Bash', { command }, ctx);
  assert.equal(bash('agent-fuse uninstall')?.kind, 'block');
  assert.equal(bash('kill -9 4242')?.kind, 'block');
  assert.equal(bash('rm -rf ~/.agent-fuse')?.kind, 'block');
  assert.equal(bash('rm -rf $HOME/.agent-fuse/sessions')?.kind, 'block');
  assert.equal(bash('cd ~ && rm -rf .agent-fuse')?.kind, undefined, 'known gap: cd is not followed');
  assert.equal(bash('echo "interval: 2s" >> ~/.agent-fuse/config.yaml')?.kind, 'notice');
  assert.equal(bash('cat ~/.agent-fuse/config.yaml'), undefined);
  assert.equal(bash('kill 4243'), undefined);
  assert.equal(checkTamper('Read', { file_path: '/home/u/.agent-fuse/paused.json' }, ctx), undefined, 'reading state is fine');
  assert.equal(checkTamper('Bash', undefined, ctx), undefined);
  assert.equal(checkTamper('Bash', { command: 42 } as unknown as Record<string, unknown>, ctx), undefined);
});

test('a Write that drops the hook from an existing settings file is blocked; one that keeps it passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-tamper-'));
  try {
    const file = path.join(dir, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node /x/agent-fuse/dist/cli.js hook claude' }] }] } }));
    const ctx = { stateDir: path.join(dir, 'state'), home: dir, cwd: dir };
    assert.equal(checkTamper('Write', { file_path: file, content: '{"model":"opus"}' }, ctx)?.kind, 'block');
    assert.equal(checkTamper('Write', { file_path: file, content: fs.readFileSync(file, 'utf8').replace('}}', ', "model": "opus" }}') }, ctx), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a blocked tool call is logged and explained; a config edit is logged and let through', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-tamper-hook-'));
  try {
    const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };
    const run = (tool_input: Record<string, unknown>, tool_name = 'Bash') =>
      spawnSync(process.execPath, [CLI, 'hook', 'claude'], {
        input: JSON.stringify({ session_id: 'T1', hook_event_name: 'PreToolUse', cwd: home, tool_name, tool_input }),
        env,
        encoding: 'utf8',
      });
    const blocked = run({ command: 'agent-fuse resume --all' });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /agent-fuse blocked this tool call: "agent-fuse resume" is for the user to run/);
    const ok = run({ file_path: path.join(home, 'config.yaml'), content: 'interval: 2s\n' }, 'Write');
    assert.equal(ok.status, 0);
    const events = fs.readFileSync(path.join(home, 'events.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(events.some(e => e.type === 'tamper-blocked' && e.reason.includes('agent-fuse resume')));
    assert.ok(events.some(e => e.type === 'tamper-notice'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a frozen daemon (SIGSTOP) is woken by the next hook call; a dead one is logged and replaced', { timeout: 30_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-stall-'));
  // Stand-in "daemon": a sleep in its own process group, stopped like a frozen daemon would be.
  const fake = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
  const stat = (pid: number) => {
    try {
      return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    } catch {
      return 'gone';
    }
  };
  let spawned: number | undefined;
  try {
    const old = Date.now() - 120_000;
    // The real daemon this test ends up starting must not act on anything: every rule off.
    const ids = fs.readdirSync(path.join(path.dirname(CLI), '..', 'rules'));
    fs.writeFileSync(path.join(home, 'config.yaml'), `protected_roots: []\nrules:\n${ids.map(id => `  ${id}: { enabled: false }`).join('\n')}\n`);
    fs.writeFileSync(path.join(home, 'daemon.pid'), JSON.stringify({ pid: fake.pid, startedAt: old }));
    fs.writeFileSync(path.join(home, 'daemon.beat'), '');
    fs.utimesSync(path.join(home, 'daemon.beat'), old / 1000, old / 1000);
    process.kill(fake.pid!, 'SIGSTOP');
    await new Promise(r => setTimeout(r, 100));
    assert.match(stat(fake.pid!), /T/);

    const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_NOTIFY: '1' };
    const payload = JSON.stringify({ session_id: 'S1', hook_event_name: 'PreToolUse', cwd: home, tool_name: 'Bash', tool_input: { command: 'ls' } });
    const r = spawnSync(process.execPath, [CLI, 'hook', 'claude'], { input: payload, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const session = JSON.parse(fs.readFileSync(path.join(home, 'sessions', `${encodeURIComponent('claude:S1')}.json`), 'utf8'));
    if (session.pid > 0) {
      assert.doesNotMatch(stat(fake.pid!), /T/, 'the frozen daemon was continued');
      const events = fs.readFileSync(path.join(home, 'events.log'), 'utf8');
      assert.match(events, /"daemon-stalled"/);

      // Now the "daemon" dies: the next hook call notes it and starts a real one.
      process.kill(fake.pid!, 'SIGKILL');
      await new Promise(r => setTimeout(r, 200));
      const r2 = spawnSync(process.execPath, [CLI, 'hook', 'claude'], { input: payload, env, encoding: 'utf8' });
      assert.equal(r2.status, 0);
      assert.match(fs.readFileSync(path.join(home, 'events.log'), 'utf8'), /"daemon-died"/);
      for (let i = 0; i < 50 && spawned === undefined; i++) {
        await new Promise(r => setTimeout(r, 100));
        const info = JSON.parse(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8'));
        if (info.pid !== fake.pid) spawned = info.pid;
      }
      assert.ok(spawned, 'a new daemon started');
    }
  } finally {
    for (const pid of [fake.pid, spawned]) {
      try {
        if (pid) process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('missingHooks names agents whose hook was removed while they still run', async () => {
  const { missingHooks } = await import('../src/daemon.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-missing-'));
  try {
    const s = { id: 'claude:x', agent: 'claude' as const, mode: 'hook' as const, pid: 1, cwd: home, startedAt: 0, lastSeen: 0 };
    assert.deepEqual(missingHooks([s], home), ['claude']);
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x/agent-fuse/dist/cli.js hook claude' }] }] } }));
    assert.deepEqual(missingHooks([s], home), []);
    assert.deepEqual(missingHooks([{ ...s, mode: 'run' }], home), [], 'run sessions need no hook');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
