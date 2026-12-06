// Evaluates rules against the recorded series and reports trips.

import { GLOBAL_SCOPE, METRICS } from './metrics.ts';
import type { SeriesStore } from './series.ts';
import { formatBytes, formatDuration } from './units.ts';
import type { Rule, Trip } from './types.ts';

/** Gauges older than this are treated as stale (the probe stopped reporting). */
const STALE_MS = 30_000;
/** How far back `descendant_exec` looks when the rule has no window. */
const EXEC_LOOKBACK_MS = 30_000;

export interface EngineContext {
  /** Live sessions, by id. */
  active: string[];
  /** Display names for scopes, e.g. bundle id -> "Finder". */
  labels?: Record<string, string>;
}

/** How close one rule is to tripping, for the live view (`agent-fuse top`). */
export interface Heat {
  rule: string;
  title: string;
  metric: string;
  /** The hottest scope (session, app or the whole machine). */
  scope: string;
  label: string;
  value: number;
  threshold: number;
  /** 0 = nowhere near, 1 = at the threshold (or past it). */
  ratio: number;
  /** False while a tripped rule waits for its condition to clear before it can trip again. */
  armed: boolean;
}

export class Engine {
  private cooldownUntil = new Map<string, number>();
  /**
   * Rule+scope pairs that tripped and have not yet gone back below their threshold.
   * Like a real alarm, a rule re-arms only after its condition clears once, so resuming
   * while a gauge is still high does not trip again straight away.
   */
  private disarmed = new Set<string>();
  private resetAt = -Infinity;

  rules: Rule[];
  private store: SeriesStore;

  constructor(rules: Rule[], store: SeriesStore) {
    this.rules = rules;
    this.store = store;
    this.store.retention = Math.max(
      this.store.retention,
      ...rules.map(r => Math.max(r.detect.window, r.detect.for ?? 0) + 60_000),
    );
  }

  /** Forget samples seen before `now` (used after the user resumes). Tripped rules stay disarmed until they clear. */
  reset(now: number): void {
    this.resetAt = now;
    this.cooldownUntil.clear();
  }

  evaluate(now: number, ctx: EngineContext): Trip[] {
    const trips: Trip[] = [];
    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      const d = rule.detect;
      for (const scope of this.store.scopes(d.metric)) {
        if (d.scope && !d.scope.includes(scope)) continue;
        if (d.excludeScope?.includes(scope)) continue;
        const key = `${rule.id}\u0000${scope}`;
        const value = this.value(rule, scope, now);
        // No data (stale, or nothing since a reset) is "unknown": it neither trips nor re-arms.
        if (value === undefined) continue;
        const met = (d.gte === undefined || value >= d.gte) && (d.lte === undefined || value <= d.lte);
        if (!met) {
          this.disarmed.delete(key);
          continue;
        }
        if (this.disarmed.has(key)) continue;
        if ((this.cooldownUntil.get(key) ?? -Infinity) > now) continue;

        const sessions = this.targets(rule, scope, now, ctx);
        if (sessions === undefined) continue;

        this.disarmed.add(key);
        this.cooldownUntil.set(key, now + rule.cooldown);
        trips.push({ rule, scope, value, sessions, message: formatMessage(rule, scope, value, ctx.labels), at: now });
      }
    }
    return trips;
  }

  /**
   * For each enabled rule with data, its hottest scope and how close that is to the threshold.
   * Read-only: it never trips, re-arms or starts a cooldown. Hottest first.
   */
  heat(now: number, labels?: Record<string, string>): Heat[] {
    const out: Heat[] = [];
    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      const d = rule.detect;
      const threshold = d.gte ?? d.lte;
      if (threshold === undefined) continue;
      let best: Heat | undefined;
      for (const scope of this.store.scopes(d.metric)) {
        if (d.scope && !d.scope.includes(scope)) continue;
        if (d.excludeScope?.includes(scope)) continue;
        const value = this.value(rule, scope, now, true);
        if (value === undefined) continue;
        const ratio = d.gte !== undefined ? (d.gte > 0 ? value / d.gte : 1) : value <= 0 ? 1 : threshold / value;
        if (best && best.ratio >= ratio) continue;
        const label = scope === GLOBAL_SCOPE ? 'machine' : (labels?.[scope] ?? scope);
        best = { rule: rule.id, title: rule.title, metric: d.metric, scope, label, value, threshold, ratio, armed: !this.disarmed.has(`${rule.id}\u0000${scope}`) };
      }
      if (best) out.push(best);
    }
    return out.sort((a, b) => b.ratio - a.ratio);
  }

  /** The rule's measured value for one scope. `peek` ignores `for` (show the gauge even before it has held). */
  private value(rule: Rule, scope: string, now: number, peek = false): number | undefined {
    const d = rule.detect;
    const since = Math.max(now - d.window, this.resetAt);
    if (d.agg === 'count') {
      return this.store.eventsSince(d.metric, scope, since).reduce((sum, e) => sum + e.n, 0);
    }
    const all = this.store.points(d.metric, scope, this.resetAt);
    const last = all[all.length - 1];
    if (!last || now - last.t > STALE_MS) return undefined;

    if (d.agg === 'last') {
      if (d.for === undefined || peek) return last.v;
      // Every sample from the last one at or before (now - for) onwards must match.
      let anchor = -1;
      for (let i = 0; i < all.length; i++) if (all[i]!.t <= now - d.for) anchor = i;
      if (anchor < 0) return undefined;
      const held = all.slice(anchor).every(p => (d.gte === undefined || p.v >= d.gte) && (d.lte === undefined || p.v <= d.lte));
      return held ? last.v : undefined;
    }

    const recent = all.filter(p => p.t >= since);
    if (recent.length === 0) return undefined;
    if (d.agg === 'rise') return last.v - Math.min(...recent.map(p => p.v));
    return Math.max(...recent.map(p => p.v)) - last.v; // fall
  }

  /** Which sessions a trip acts on, or undefined when the rule's `when` is not met. */
  private targets(rule: Rule, scope: string, now: number, ctx: EngineContext): string[] | undefined {
    const info = METRICS[rule.detect.metric]!;
    const sessionScoped = info.scope === 'session' || (info.scope === 'session-or-global' && scope !== GLOBAL_SCOPE);
    let sessions: string[];
    if (sessionScoped) {
      if (!ctx.active.includes(scope)) return undefined;
      sessions = [scope];
    } else {
      sessions = [...ctx.active];
      if (rule.when.sessionActive && sessions.length === 0) return undefined;
    }

    const names = rule.when.descendantExec;
    if (names) {
      const since = Math.max(now - Math.max(rule.detect.window, EXEC_LOOKBACK_MS), this.resetAt);
      sessions = sessions.filter(s =>
        this.store.eventsSince('procs.exec', s, since).some(e => e.label !== undefined && names.includes(e.label)),
      );
      if (sessions.length === 0) return undefined;
    }
    return sessions;
  }
}

export function formatValue(metric: string, value: number): string {
  const unit = METRICS[metric]?.unit;
  if (unit === 'bytes') return formatBytes(value);
  if (unit === 'percent') return `${Math.round(value)}%`;
  return String(Math.round(value * 100) / 100);
}

export function formatMessage(rule: Rule, scope: string, value: number, labels?: Record<string, string>): string {
  const d = rule.detect;
  const threshold = d.gte ?? d.lte;
  const vars: Record<string, string> = {
    value: formatValue(d.metric, value),
    threshold: threshold === undefined ? '' : formatValue(d.metric, threshold),
    window: formatDuration(d.window),
    for: d.for === undefined ? '' : formatDuration(d.for),
    scope,
    app: labels?.[scope] ?? scope,
    metric: d.metric,
  };
  return rule.message.replace(/\{(\w+)\}/g, (m, name: string) => vars[name] ?? m);
}
