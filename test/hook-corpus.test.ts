// Every case in test/fixtures/hook-corpus.json against the TypeScript sources. The same
// corpus guards the compiled build in scripts/safe-build.sh.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every corpus case is a separate hook run from the TypeScript sources: slow, longer on a CI runner.
test('hook corpus: only tripped sessions and tampering exit 2; everything else exits 0', { timeout: 300_000 }, () => {
  const res = spawnSync(process.execPath, [path.join(root, 'scripts', 'hook-smoke.mjs'), path.join(root, 'src', 'cli.ts')], {
    encoding: 'utf8',
    timeout: 290_000,
    env: { ...process.env, SMOKE_JOBS: '2' }, // other tests run alongside; keep the machine responsive
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
