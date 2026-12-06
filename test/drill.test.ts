// `agent-fuse drill`: one real drill end to end (small: two processes, 80 empty files), the
// installed-hook check against a fake home, and nothing left behind.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, hookCommand, installedCommands } from '../src/adapters/adapters.ts';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');

test('installedCommands finds our hook command among other hooks', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-cmds-'));
  try {
    const ours = hookCommand(process.execPath, CLI, 'claude');
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'other-tool hook' }, { type: 'command', command: ours }] }], SessionStart: [{ hooks: [{ type: 'command', command: ours }] }] } }),
    );
    assert.deepEqual(installedCommands(ADAPTERS.claude!, home), [ours]);
    assert.deepEqual(installedCommands(ADAPTERS.codex!, home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a drill trips, pauses, checks the installed hook, and cleans up after itself', { timeout: 90_000 }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-drillhome-'));
  try {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: hookCommand(process.execPath, CLI, 'claude') }] }] } }));
    const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('agent-fuse-drill-'));
    // As if the drill ran inside a GitHub workflow: it must not write into the job's files.
    const ghOut = path.join(home, 'gh-output');
    const ghSummary = path.join(home, 'gh-summary');
    const env = {
      ...process.env,
      HOME: home,
      AGENT_FUSE_HOME: path.join(home, 'state'),
      AGENT_FUSE_NO_DAEMON: '1',
      AGENT_FUSE_NO_NOTIFY: '1',
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: ghOut,
      GITHUB_STEP_SUMMARY: ghSummary,
    };
    const r = spawnSync(process.execPath, [CLI, 'drill', '--only', 'mass-delete'], { env, encoding: 'utf8', timeout: 80_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /✓ mass-delete .* tripped in [\d.]+s, \d+ process(es)? paused \(checked: stopped\)/);
    assert.match(r.stdout, /✓ claude hook/);
    assert.match(r.stdout, /– codex hook\s+not installed/);
    assert.match(r.stdout, /All \d+ checks passed/);
    const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('agent-fuse-drill-'));
    assert.deepEqual(after, before, 'the temporary folders are gone');
    assert.equal(fs.existsSync(path.join(home, 'state')), false, "the user's own state folder was never written");
    assert.ok(!fs.existsSync(ghOut) && !fs.existsSync(ghSummary), 'nothing written to GitHub job files');
    assert.doesNotMatch(r.stdout, /^::(error|warning)/m, 'no annotations');

    const bad = spawnSync(process.execPath, [CLI, 'drill', '--only', 'window-flood'], { env, encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /No drill for window-flood/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
