// Every bundled rule must load, and must ship at least one case that trips and one
// that stays quiet. Contributors adding a rule get this check for free.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRulesFromDir } from '../src/core/rules.ts';
import { runRuleCases } from '../src/core/cases.ts';

const RULES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rules');
const { rules, errors } = loadRulesFromDir(RULES_DIR);

test('bundled rules load without errors', () => {
  assert.deepEqual(errors, []);
  assert.ok(rules.length >= 5);
});

for (const rule of rules) {
  test(`rule ${rule.id}: cases`, () => {
    const dir = path.join(RULES_DIR, rule.id);
    const results = runRuleCases(rule, dir);
    const failed = results.filter(r => !r.ok).map(r => `${path.basename(r.file)}: ${r.detail}`);
    assert.deepEqual(failed, []);
    const cases = fs.readdirSync(path.join(dir, 'cases')).map(f => JSON.parse(fs.readFileSync(path.join(dir, 'cases', f), 'utf8')));
    assert.ok(cases.some(c => c.expect.trip === true), `${rule.id} needs a case that trips`);
    assert.ok(cases.some(c => c.expect.trip === false), `${rule.id} needs a case that stays quiet`);
  });
}
