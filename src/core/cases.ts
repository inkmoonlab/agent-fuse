// Runs a rule's test cases (rules/<id>/cases/*.json). Every rule in the bundled
// pack ships with cases that must trip and cases that must stay quiet.

import fs from 'node:fs';
import path from 'node:path';
import { Engine } from './engine.ts';
import { GLOBAL_SCOPE, METRICS } from './metrics.ts';
import { SeriesStore } from './series.ts';
import { parseDuration, parseQuantity } from './units.ts';
import type { Rule } from './types.ts';

interface CaseStep {
  t: string | number;
  gauge?: { metric: string; scope?: string; value: number | string };
  event?: { metric: string; scope?: string; label?: string; n?: number };
}

export interface RuleCase {
  name: string;
  /** Live sessions during the case (default ["s1"]). */
  sessions?: string[];
  timeline: CaseStep[];
  /** Also evaluate at this time after the last step. */
  evaluate_until?: string | number;
  expect: { trip: boolean; sessions?: string[]; by?: string | number };
}

export interface CaseResult {
  name: string;
  file: string;
  ok: boolean;
  detail: string;
}

function defaultScope(metric: string, sessions: string[]): string {
  const scope = METRICS[metric]?.scope;
  return scope === 'session' || scope === 'session-or-global' ? sessions[0] ?? 's1' : GLOBAL_SCOPE;
}

export function runCase(rule: Rule, c: RuleCase, file = '<case>'): CaseResult {
  const sessions = c.sessions ?? ['s1'];
  const store = new SeriesStore();
  const engine = new Engine([{ ...rule, enabled: true }], store);
  const steps = [...c.timeline]
    .map(s => ({ ...s, ms: parseDuration(s.t) }))
    .sort((a, b) => a.ms - b.ms);
  const times = [...new Set(steps.map(s => s.ms))];
  if (c.evaluate_until !== undefined) {
    const end = parseDuration(c.evaluate_until);
    const last = times[times.length - 1] ?? 0;
    for (let t = last + 1000; t <= end; t += 1000) times.push(t);
  }

  let firstTrip: { at: number; sessions: string[] } | undefined;
  let i = 0;
  for (const t of times) {
    while (i < steps.length && steps[i]!.ms === t) {
      const s = steps[i++]!;
      if (s.gauge) {
        store.gauge(s.gauge.metric, s.gauge.scope ?? defaultScope(s.gauge.metric, sessions), t, parseQuantity(s.gauge.value));
      }
      if (s.event) {
        store.event(s.event.metric, s.event.scope ?? defaultScope(s.event.metric, sessions), t, s.event.label, s.event.n ?? 1);
      }
    }
    const trips = engine.evaluate(t, { active: sessions });
    if (trips.length && !firstTrip) firstTrip = { at: t, sessions: trips.flatMap(x => x.sessions) };
  }

  const want = c.expect;
  const name = c.name;
  if (!want.trip) {
    return firstTrip
      ? { name, file, ok: false, detail: `expected no trip, but it tripped at ${firstTrip.at}ms` }
      : { name, file, ok: true, detail: 'stayed quiet' };
  }
  if (!firstTrip) return { name, file, ok: false, detail: 'expected a trip, but the rule never fired' };
  if (want.by !== undefined && firstTrip.at > parseDuration(want.by)) {
    return { name, file, ok: false, detail: `tripped at ${firstTrip.at}ms, later than ${want.by}` };
  }
  if (want.sessions) {
    const got = [...new Set(firstTrip.sessions)].sort();
    const exp = [...want.sessions].sort();
    if (got.join(',') !== exp.join(',')) {
      return { name, file, ok: false, detail: `acted on [${got}], expected [${exp}]` };
    }
  }
  return { name, file, ok: true, detail: `tripped at ${firstTrip.at}ms` };
}

/** Run every case in `<ruleDir>/cases/*.json`. */
export function runRuleCases(rule: Rule, ruleDir: string): CaseResult[] {
  const dir = path.join(ruleDir, 'cases');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => {
      const file = path.join(dir, f);
      try {
        const c = JSON.parse(fs.readFileSync(file, 'utf8')) as RuleCase;
        return runCase(rule, c, file);
      } catch (e) {
        return { name: f, file, ok: false, detail: `could not run: ${(e as Error).message}` };
      }
    });
}
