// Records the README demo from a real run: a script starts 30 sleeping processes under
// `agent-fuse run`, the fuse pauses it, and a second terminal runs `status` and `kill`.
// Everything happens in a temporary home with process-explosion lowered to 20, so it stays
// small (31 processes for a few seconds) and touches nothing of yours. No windows are opened.
//
//   node scripts/demo/record.mjs docs/demo.json     (needs a build: npm run build)
//   node scripts/demo/render-svg.mjs docs/demo.json docs/demo.svg

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'dist', 'cli.js');
const out = process.argv[2] ?? path.join(root, 'docs', 'demo.json');
if (!fs.existsSync(cli)) {
  console.error('No build found: run npm run build first.');
  process.exit(2);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fuse-demo-')));
const home = path.join(tmp, 'home');
const state = path.join(home, '.agent-fuse');
const project = path.join(home, 'thumbs');
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(state, 'config.yaml'), 'interval: 250ms\nrules:\n  process-explosion: { gte: 20 }\n');
fs.writeFileSync(
  path.join(project, 'runaway.sh'),
  '#!/bin/sh\necho "generating thumbnails..."\ni=0\nwhile [ $i -lt 30 ]; do sleep 60 & i=$((i+1)); done\nwait\n',
  { mode: 0o755 },
);

const env = { ...process.env, HOME: home, AGENT_FUSE_HOME: state, AGENT_FUSE_NO_DAEMON: '1', AGENT_FUSE_NO_NOTIFY: '1' };
for (const k of Object.keys(env)) if (k.startsWith('GITHUB_')) delete env[k];
const clean = s => s.split(tmp).join('/tmp/demo').split(home).join('~');
const fuse = (...args) => clean(execFileSync(process.execPath, [cli, ...args], { env, cwd: project, encoding: 'utf8' }));

let run;
try {
  const t0 = Date.now();
  const chunks = [];
  run = spawn(process.execPath, [cli, 'run', '--', './runaway.sh'], { env, cwd: project, detached: true });
  const take = d => chunks.push({ t: Date.now() - t0, text: clean(d.toString()) });
  run.stdout.on('data', take);
  run.stderr.on('data', take);
  const deadline = Date.now() + 20_000;
  while (!chunks.map(c => c.text).join('').includes('resume:')) {
    if (Date.now() > deadline) throw new Error('the fuse did not trip within 20 s');
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 300));
  const status = fuse('status');
  const id = /run-\d+/.exec(status)?.[0];
  if (!id) throw new Error(`no run session in status:\n${status}`);
  const killed = fuse('kill', id);
  const cast = {
    note: 'Recorded by scripts/demo/record.mjs with process-explosion lowered to 20.',
    prompt: '~/thumbs $ ',
    agent: { command: 'agent-fuse run -- ./runaway.sh', output: chunks },
    you: [
      { command: 'agent-fuse status', output: status },
      { command: `agent-fuse kill ${id}`, output: killed },
    ],
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(cast, null, 2) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), out)}`);
} finally {
  try {
    if (run?.pid) process.kill(-run.pid, 'SIGKILL');
  } catch {
    // already gone
  }
  try {
    execFileSync('pkill', ['-KILL', '-f', `${tmp}`], { stdio: 'ignore' });
  } catch {
    // nothing left
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
