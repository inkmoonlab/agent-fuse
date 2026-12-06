// Load and validate rule files. Errors name the file and the field, so a contributor
// can fix a rule without reading this code.

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { METRICS } from './metrics.ts';
import { parseDuration, parseQuantity } from './units.ts';
import type { Action, Aggregation, Rule } from './types.ts';

const ACTIONS: Action[] = ['pause', 'kill', 'notify', 'log'];
const AGGS: Aggregation[] = ['last', 'rise', 'fall', 'count'];
const RULE_KEYS = ['id', 'title', 'description', 'detect', 'when', 'action', 'message', 'cooldown', 'enabled'];
const DETECT_KEYS = ['metric', 'agg', 'window', 'gte', 'lte', 'for', 'scope', 'exclude_scope', 'app', 'exclude_app'];
const WHEN_KEYS = ['session_active', 'descendant_exec'];
const OVERRIDE_KEYS = ['enabled', 'gte', 'lte', 'window', 'for', 'action', 'cooldown'];

export class RuleError extends Error {}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkKeys(obj: Obj, allowed: string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new RuleError(`${where}: unknown field "${k}" (allowed: ${allowed.join(', ')})`);
  }
}

function strList(v: unknown, where: string): string[] {
  const list = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(list) || !list.every(x => typeof x === 'string' && x.length > 0)) {
    throw new RuleError(`${where}: expected a list of names`);
  }
  return list as string[];
}

function actionList(v: unknown, where: string): Action[] {
  const list = strList(v, where);
  for (const a of list) {
    if (!ACTIONS.includes(a as Action)) throw new RuleError(`${where}: unknown action "${a}" (allowed: ${ACTIONS.join(', ')})`);
  }
  if (list.length === 0) throw new RuleError(`${where}: needs at least one action`);
  return list as Action[];
}

function wrap<T>(where: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RuleError) throw e;
    throw new RuleError(`${where}: ${(e as Error).message}`);
  }
}

/** Turn a parsed YAML/JSON object into a validated Rule. */
export function parseRule(raw: unknown, source = '<rule>'): Rule {
  if (!isObj(raw)) throw new RuleError(`${source}: a rule must be a mapping`);
  checkKeys(raw, RULE_KEYS, source);

  const id = raw.id;
  if (typeof id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    throw new RuleError(`${source}: "id" must be kebab-case, like "window-flood"`);
  }
  const at = `${source} (${id})`;
  if (typeof raw.title !== 'string' || !raw.title) throw new RuleError(`${at}: "title" is required`);
  if (typeof raw.message !== 'string' || !raw.message) throw new RuleError(`${at}: "message" is required`);
  if (raw.description !== undefined && typeof raw.description !== 'string') throw new RuleError(`${at}: "description" must be text`);

  if (!isObj(raw.detect)) throw new RuleError(`${at}: "detect" is required`);
  const d = raw.detect;
  checkKeys(d, DETECT_KEYS, `${at} detect`);
  const metric = d.metric;
  if (typeof metric !== 'string' || !METRICS[metric]) {
    throw new RuleError(`${at}: detect.metric must be one of ${Object.keys(METRICS).join(', ')}`);
  }
  const info = METRICS[metric]!;
  const agg = d.agg;
  if (typeof agg !== 'string' || !AGGS.includes(agg as Aggregation)) {
    throw new RuleError(`${at}: detect.agg must be one of ${AGGS.join(', ')}`);
  }
  if (info.kind === 'events' && agg !== 'count') throw new RuleError(`${at}: ${metric} is an event stream; use agg: count`);
  if (info.kind === 'gauge' && agg === 'count') throw new RuleError(`${at}: ${metric} is a gauge; use last, rise or fall`);
  if (d.gte === undefined && d.lte === undefined) throw new RuleError(`${at}: detect needs "gte" or "lte"`);
  if (agg !== 'last' && d.window === undefined) throw new RuleError(`${at}: detect.window is required for agg: ${agg}`);
  if (agg !== 'last' && d.for !== undefined) throw new RuleError(`${at}: detect.for only works with agg: last`);
  if (d.scope !== undefined && d.app !== undefined) throw new RuleError(`${at}: use either detect.scope or detect.app, not both`);
  if (d.exclude_scope !== undefined && d.exclude_app !== undefined) {
    throw new RuleError(`${at}: use either detect.exclude_scope or detect.exclude_app, not both`);
  }

  const scope = d.scope ?? d.app;
  const exclude = d.exclude_scope ?? d.exclude_app;
  const detect = wrap(`${at} detect`, () => ({
    metric,
    agg: agg as Aggregation,
    window: d.window === undefined ? 0 : parseDuration(d.window),
    gte: d.gte === undefined ? undefined : parseQuantity(d.gte),
    lte: d.lte === undefined ? undefined : parseQuantity(d.lte),
    for: d.for === undefined ? undefined : parseDuration(d.for),
    scope: scope === undefined ? undefined : strList(scope, `${at} detect.scope`),
    excludeScope: exclude === undefined ? undefined : strList(exclude, `${at} detect.exclude_scope`),
  }));

  let sessionActive = true;
  let descendantExec: string[] | undefined;
  if (raw.when !== undefined) {
    if (!isObj(raw.when)) throw new RuleError(`${at}: "when" must be a mapping`);
    checkKeys(raw.when, WHEN_KEYS, `${at} when`);
    if (raw.when.session_active !== undefined) {
      if (typeof raw.when.session_active !== 'boolean') throw new RuleError(`${at}: when.session_active must be true or false`);
      sessionActive = raw.when.session_active;
    }
    if (raw.when.descendant_exec !== undefined) descendantExec = strList(raw.when.descendant_exec, `${at} when.descendant_exec`);
  }

  const actions = actionList(raw.action, `${at} action`);
  const cooldown = raw.cooldown === undefined
    ? Math.max(detect.window, detect.for ?? 0, 60_000)
    : wrap(`${at} cooldown`, () => parseDuration(raw.cooldown));
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new RuleError(`${at}: "enabled" must be true or false`);

  return {
    id,
    title: raw.title,
    description: (raw.description as string | undefined) ?? '',
    detect,
    when: { sessionActive, descendantExec },
    actions,
    message: raw.message,
    cooldown,
    enabled: raw.enabled !== false,
    source,
  };
}

/** Apply a user's override (from config.yaml `rules:`) to a built-in rule. */
export function applyOverride(rule: Rule, override: unknown): Rule {
  const where = `config rules.${rule.id}`;
  if (!isObj(override)) throw new RuleError(`${where}: must be a mapping`);
  checkKeys(override, OVERRIDE_KEYS, where);
  const out: Rule = { ...rule, detect: { ...rule.detect } };
  wrap(where, () => {
    if (override.enabled !== undefined) out.enabled = override.enabled === true;
    if (override.gte !== undefined) out.detect.gte = parseQuantity(override.gte);
    if (override.lte !== undefined) out.detect.lte = parseQuantity(override.lte);
    if (override.window !== undefined) out.detect.window = parseDuration(override.window);
    if (override.for !== undefined) out.detect.for = parseDuration(override.for);
    if (override.cooldown !== undefined) out.cooldown = parseDuration(override.cooldown);
    if (override.action !== undefined) out.actions = actionList(override.action, `${where} action`);
  });
  return out;
}

export function loadRuleFile(file: string): Rule {
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new RuleError(`${file}: ${(e as Error).message}`);
  }
  return parseRule(raw, file);
}

export interface LoadResult {
  rules: Rule[];
  errors: string[];
}

/**
 * Load every rule under `dir`: `dir/<id>/rule.yaml` (the layout used by the bundled
 * rule pack, with test cases beside each rule) and loose `dir/*.yaml` files (user rules).
 */
export function loadRulesFromDir(dir: string): LoadResult {
  const out: LoadResult = { rules: [], errors: [] };
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    let file: string | undefined;
    if (entry.isDirectory()) {
      const candidate = path.join(dir, entry.name, 'rule.yaml');
      if (fs.existsSync(candidate)) file = candidate;
    } else if (/\.ya?ml$/.test(entry.name)) {
      file = path.join(dir, entry.name);
    }
    if (!file) continue;
    try {
      const rule = loadRuleFile(file);
      if (entry.isDirectory() && rule.id !== entry.name) {
        out.errors.push(`${file}: id "${rule.id}" must match its folder name "${entry.name}"`);
        continue;
      }
      out.rules.push(rule);
    } catch (e) {
      out.errors.push((e as Error).message);
    }
  }
  return out;
}

/** Merge rule sets: later sets replace earlier rules with the same id. */
export function mergeRules(...sets: Rule[][]): Rule[] {
  const byId = new Map<string, Rule>();
  for (const set of sets) for (const r of set) byId.set(r.id, r);
  return [...byId.values()];
}
