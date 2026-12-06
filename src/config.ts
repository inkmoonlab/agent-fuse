// User configuration (~/.agent-fuse/config.yaml) and rule loading.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { applyOverride, loadRulesFromDir, mergeRules } from './core/rules.ts';
import type { Rule } from './core/types.ts';
import { parseDuration } from './core/units.ts';
import { DEFAULT_IGNORE } from './probes/fswatch.ts';
import { paths } from './state/store.ts';

export interface Config {
  interval: number;
  /** Hook sessions count as active for this long after their last event. */
  activeWindow: number;
  protectedRoots: string[];
  ignore: string[];
  ruleOverrides: Record<string, unknown>;
  snapshots: SnapshotConfig;
}

export interface SnapshotConfig {
  /** Snapshot a session's git project when a rule pauses or kills it. */
  onTrip: boolean;
  /** Also snapshot active sessions' projects this often when something changed (0 = never). */
  every: number;
  /** Never snapshot repositories under these folders. */
  exclude: string[];
}

const CONFIG_KEYS = ['interval', 'active_window', 'protected_roots', 'ignore', 'rules', 'snapshots'];

export function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export function defaultConfig(): Config {
  return {
    interval: 1000,
    activeWindow: 15 * 60_000,
    protectedRoots: ['~/Documents', '~/Desktop'].map(expandHome),
    ignore: [...DEFAULT_IGNORE],
    ruleOverrides: {},
    snapshots: { onTrip: true, every: 0, exclude: ['~/Library'].map(expandHome) },
  };
}

export function loadConfig(file = paths.config()): { config: Config; errors: string[] } {
  const config = defaultConfig();
  const errors: string[] = [];
  if (!fs.existsSync(file)) return { config, errors };
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch (e) {
    return { config, errors: [`${file}: ${(e as Error).message}`] };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { config, errors: [`${file}: must be a mapping`] };
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!CONFIG_KEYS.includes(k)) errors.push(`${file}: unknown setting "${k}"`);
  try {
    if (r.interval !== undefined) config.interval = Math.max(250, parseDuration(r.interval));
    if (r.active_window !== undefined) config.activeWindow = parseDuration(r.active_window);
  } catch (e) {
    errors.push(`${file}: ${(e as Error).message}`);
  }
  if (r.protected_roots !== undefined) {
    if (Array.isArray(r.protected_roots) && r.protected_roots.every(x => typeof x === 'string')) {
      config.protectedRoots = (r.protected_roots as string[]).map(expandHome);
    } else errors.push(`${file}: protected_roots must be a list of folders`);
  }
  if (r.ignore !== undefined) {
    if (Array.isArray(r.ignore) && r.ignore.every(x => typeof x === 'string')) config.ignore = [...DEFAULT_IGNORE, ...(r.ignore as string[])];
    else errors.push(`${file}: ignore must be a list of folder names`);
  }
  if (r.snapshots !== undefined) {
    const sn = r.snapshots as Record<string, unknown>;
    if (typeof sn !== 'object' || sn === null || Array.isArray(sn)) errors.push(`${file}: snapshots must be a mapping`);
    else {
      for (const k of Object.keys(sn)) if (!['on_trip', 'every', 'exclude'].includes(k)) errors.push(`${file}: unknown setting "snapshots.${k}"`);
      if (sn.on_trip !== undefined) {
        if (typeof sn.on_trip === 'boolean') config.snapshots.onTrip = sn.on_trip;
        else errors.push(`${file}: snapshots.on_trip must be true or false`);
      }
      if (sn.every !== undefined) {
        try {
          config.snapshots.every = sn.every === false || sn.every === 'off' || sn.every === 0 ? 0 : Math.max(60_000, parseDuration(sn.every));
        } catch (e) {
          errors.push(`${file}: snapshots.every: ${(e as Error).message}`);
        }
      }
      if (sn.exclude !== undefined) {
        if (Array.isArray(sn.exclude) && sn.exclude.every(x => typeof x === 'string')) {
          config.snapshots.exclude = [...config.snapshots.exclude, ...(sn.exclude as string[]).map(expandHome)];
        } else errors.push(`${file}: snapshots.exclude must be a list of folders`);
      }
    }
  }
  if (r.rules !== undefined) {
    if (typeof r.rules === 'object' && r.rules !== null && !Array.isArray(r.rules)) config.ruleOverrides = r.rules as Record<string, unknown>;
    else errors.push(`${file}: rules must be a mapping of rule id to settings`);
  }
  return { config, errors };
}

export function bundledRulesDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/config.ts (dev) and dist/config.js (published) both sit one level below the package root.
  return path.resolve(here, '..', 'rules');
}

export function loadAllRules(config: Config, dirs = [bundledRulesDir(), paths.userRules()]): { rules: Rule[]; errors: string[] } {
  const errors: string[] = [];
  const sets = dirs.map(d => {
    const res = loadRulesFromDir(d);
    errors.push(...res.errors);
    return res.rules;
  });
  let rules = mergeRules(...sets);
  rules = rules.map(rule => {
    const o = config.ruleOverrides[rule.id];
    if (o === undefined) return rule;
    try {
      return applyOverride(rule, o);
    } catch (e) {
      errors.push((e as Error).message);
      return rule;
    }
  });
  for (const id of Object.keys(config.ruleOverrides)) {
    if (!rules.some(r => r.id === id)) errors.push(`config rules.${id}: no rule with this id`);
  }
  return { rules, errors };
}
