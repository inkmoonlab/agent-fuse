// CI use: `agent-fuse run --github --on-trip kill` and the composite action around it.
// GitHub's files ($GITHUB_OUTPUT, $GITHUB_STEP_SUMMARY) are temporary files here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const TWELVE = 'i=0; while [ $i -lt 12 ]; do sleep 2 & i=$((i+1)); done; wait';

function ci(args: string[], config = 'interval: 250ms\nrules:\n  process-explosion: { gte: 8 }\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-gh-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.yaml'), config);
  const out = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  const env = { ...process.env, AGENT_FUSE_HOME: home, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1', GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary };
  const r = spawnSync(process.execPath, [CLI, 'run', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const result = { status: r.status, stdout: r.stdout, stderr: r.stderr, output: read(out), summary: read(summary) };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

test('on GitHub, a kill trip fails the step with an annotation, outputs and a summary', { timeout: 60_000 }, () => {
  const r = ci(['--on-trip', 'kill', '--rules', 'process-explosion', '--', 'sh', '-c', TWELVE]);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /^::error title=agent-fuse process-explosion::stopped: The agent has \d+ live child processes/m);
  assert.match(r.output, /^tripped=true$/m);
  assert.match(r.output, /^rule=process-explosion$/m);
  assert.match(r.output, new RegExp(`^exit-code=${r.status}$`, 'm'));
  assert.match(r.summary, /^# agent-fuse incident: process-explosion/m);
  assert.match(r.summary, /stopped \d+ process/);
});

test('a quiet command passes with tripped=false and a short summary', { timeout: 60_000 }, () => {
  const r = ci(['--on-trip', 'kill', '--', 'sh', '-c', 'echo hello']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /::error/);
  assert.match(r.output, /^tripped=false$/m);
  assert.match(r.output, /^exit-code=0$/m);
  assert.match(r.summary, /agent-fuse: no trips/);
});

test('notify only warns; with --fail-on-trip it fails a command that succeeded', { timeout: 90_000 }, () => {
  const warn = ci(['--on-trip', 'notify', '--rules', 'process-explosion', '--', 'sh', '-c', TWELVE]);
  assert.equal(warn.status, 0, warn.stderr);
  assert.match(warn.stdout, /^::warning title=agent-fuse process-explosion::warning: /m);
  assert.match(warn.output, /^tripped=true$/m);

  const fail = ci(['--on-trip', 'notify', '--fail-on-trip', '--rules', 'process-explosion', '--', 'sh', '-c', TWELVE]);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /^::error title=agent-fuse process-explosion::/m);
  assert.match(fail.output, /^exit-code=1$/m);
});

test('rules that only notify stay warnings under --on-trip kill: no kill, no failure, tripped=false', { timeout: 60_000 }, () => {
  const r = ci(['--on-trip', 'kill', '--fail-on-trip', '--', 'sh', '-c', TWELVE], 'interval: 250ms\nrules:\n  process-explosion: { gte: 8, action: [notify] }\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^::warning title=agent-fuse process-explosion::warning: /m);
  assert.doesNotMatch(r.stdout, /::error/);
  assert.match(r.output, /^tripped=false$/m);
  assert.match(r.summary, /Warnings \(rules that only notify\):\n\n- process-explosion: /);
});

test('runRules: --on-trip changes only rules that act; naming a rule makes it act', async () => {
  const { runRules } = await import('../src/run.ts');
  const { loadRulesFromDir } = await import('../src/core/rules.ts');
  const all = loadRulesFromDir(path.join(ROOT, 'rules')).rules;
  const byId = (rs: { id: string; actions: string[] }[]) => Object.fromEntries(rs.map(r => [r.id, r.actions.join('+')]));
  const kill = runRules(all, { onTrip: 'kill' });
  assert.equal(byId(kill.rules)['process-explosion'], 'kill+notify');
  assert.equal(byId(kill.rules)['cpu-runaway'], 'notify', 'long builds must not be killed');
  assert.equal(byId(kill.rules)['outside-writes'], 'notify');
  assert.ok(!kill.serious.has('cpu-runaway') && kill.serious.has('mass-delete'));
  const named = runRules(all, { onTrip: 'kill', rules: ['cpu-runaway'] });
  assert.deepEqual(named.rules.map(r => [r.id, r.actions.join('+'), r.enabled]), [['cpu-runaway', 'kill+notify', true]]);
  assert.ok(named.serious.has('cpu-runaway'));
});

test('bad --on-trip values and unknown rules are refused before anything runs', () => {
  assert.equal(ci(['--on-trip', 'explode', '--', 'true']).status, 2);
  const r = ci(['--rules', 'nope', '--', 'true']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown rule "nope"/);
});

test('the composite action passes inputs only through env, never into script text', () => {
  const action = YAML.parse(fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8')) as {
    runs: { using: string; steps: { run?: string; env?: Record<string, string> }[] };
    inputs: Record<string, unknown>;
    outputs: Record<string, { value: string }>;
  };
  assert.equal(action.runs.using, 'composite');
  for (const step of action.runs.steps) assert.ok(!step.run?.includes('${{'), `no expression inside: ${step.run?.slice(0, 40)}`);
  const env = action.runs.steps.find(s => s.env)?.env ?? {};
  for (const input of ['run', 'on-trip', 'rules', 'fail-on-trip', 'config']) {
    assert.ok(Object.values(env).includes(`\${{ inputs.${input} }}`), `input ${input} is passed through env`);
  }
  assert.deepEqual(Object.keys(action.outputs).sort(), ['exit-code', 'message', 'rule', 'tripped']);
});
