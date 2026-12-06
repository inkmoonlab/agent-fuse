// Hook install/uninstall runs against a temporary HOME only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, hookCommand, isInstalled, patchHooks, stableNodePath } from '../src/adapters/adapters.ts';

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-home-'));

test('install keeps other hooks, is idempotent, backs up, and uninstall restores', () => {
  const home = tmpHome();
  const fuseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-state-'));
  process.env.AGENT_FUSE_HOME = fuseHome;
  try {
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = {
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node /x/agent-board/src/hook.js claude', timeout: 5 }] }] },
    };
    fs.writeFileSync(file, JSON.stringify(original));
    const cmd = hookCommand('/usr/local/bin/node', '/opt/lib/node_modules/agent-fuse/dist/cli.js', 'claude');

    const first = patchHooks(ADAPTERS.claude!, home, cmd);
    assert.ok(first.changed);
    assert.ok(first.backup && fs.existsSync(first.backup), 'a backup is written');
    assert.match(path.basename(first.backup!), /^claude-settings\.json\./, 'backup name is visible (no leading dot)');
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.model, 'opus');
    assert.equal(after.hooks.PreToolUse.length, 2, 'the other tool keeps its hook');
    assert.equal(after.hooks.SessionStart[0].hooks[0].command, cmd);
    assert.ok(isInstalled(ADAPTERS.claude!, home));

    assert.equal(patchHooks(ADAPTERS.claude!, home, cmd).changed, false, 'second install changes nothing');

    patchHooks(ADAPTERS.claude!, home, undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
    assert.ok(!isInstalled(ADAPTERS.claude!, home));
  } finally {
    delete process.env.AGENT_FUSE_HOME;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(fuseHome, { recursive: true, force: true });
  }
});

test('install creates the codex hooks file when missing; dry run writes nothing', () => {
  const home = tmpHome();
  try {
    const dry = patchHooks(ADAPTERS.codex!, home, 'node /p/agent-fuse/dist/cli.js hook codex', true);
    assert.ok(dry.changed);
    assert.ok(!fs.existsSync(dry.file));
    patchHooks(ADAPTERS.codex!, home, 'node /p/agent-fuse/dist/cli.js hook codex');
    const data = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
    assert.deepEqual(Object.keys(data.hooks).sort(), ['PreToolUse', 'SessionStart']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('install refuses a settings file that is not a JSON object', () => {
  const home = tmpHome();
  try {
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[1,2]');
    assert.throws(() => patchHooks(ADAPTERS.claude!, home, 'x agent-fuse'), /not a JSON object/);
    assert.equal(fs.readFileSync(file, 'utf8'), '[1,2]');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('payload parsing for Claude Code and Codex', () => {
  for (const name of ['claude', 'codex']) {
    const ev = ADAPTERS[name]!.parseEvent({ hook_event_name: 'PreToolUse', session_id: 'abc', cwd: '/w', tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.deepEqual(ev, { sessionId: 'abc', cwd: '/w', event: 'PreToolUse', tool: 'Bash', input: { command: 'ls' } });
    const bare = ADAPTERS[name]!.parseEvent({ hook_event_name: 'SessionStart', session_id: 'abc', cwd: '/w', tool_input: 'not an object' });
    assert.equal(bare?.input, undefined);
    assert.equal(ADAPTERS[name]!.parseEvent({ hook_event_name: 'PreToolUse' }), undefined);
    assert.equal(ADAPTERS[name]!.parseEvent('nope'), undefined);
  }
});

test('hook command quotes paths with spaces and emoji', () => {
  assert.equal(hookCommand('/opt/node', '/Users/me/🔧 tools/agent-fuse/dist/cli.js', 'claude'), '"/opt/node" "/Users/me/🔧 tools/agent-fuse/dist/cli.js" hook claude');
});

test('hook uses the Homebrew opt link instead of the versioned Cellar path', () => {
  const real: Record<string, string> = {
    '/opt/homebrew/opt/node@24/bin/node': '/opt/homebrew/Cellar/node@24/24.21.0_2/bin/node',
    '/opt/homebrew/Cellar/node@24/24.21.0_2/bin/node': '/opt/homebrew/Cellar/node@24/24.21.0_2/bin/node',
    '/opt/homebrew/Cellar/node/25.1.0/bin/node': '/opt/homebrew/Cellar/node/25.1.0/bin/node',
  };
  const rp = (p: string) => real[p];
  assert.equal(stableNodePath('/opt/homebrew/Cellar/node@24/24.21.0_2/bin/node', rp), '/opt/homebrew/opt/node@24/bin/node');
  // the opt link is missing (or points elsewhere): keep the exact path
  assert.equal(stableNodePath('/opt/homebrew/Cellar/node/25.1.0/bin/node', rp), '/opt/homebrew/Cellar/node/25.1.0/bin/node');
  // not Homebrew: unchanged
  assert.equal(stableNodePath('/usr/local/bin/node', rp), '/usr/local/bin/node');
});
