// Time series kept in memory for the look-back windows rules need.

export interface Point {
  t: number;
  v: number;
}

export interface EventPoint {
  t: number;
  n: number;
  label?: string;
}

export class SeriesStore {
  private gauges = new Map<string, Map<string, Point[]>>();
  private events = new Map<string, Map<string, EventPoint[]>>();

  retention: number;

  constructor(retention = 15 * 60_000) {
    this.retention = retention;
  }

  gauge(metric: string, scope: string, t: number, v: number): void {
    const list = this.list(this.gauges, metric, scope);
    list.push({ t, v });
  }

  event(metric: string, scope: string, t: number, label?: string, n = 1): void {
    const list = this.list(this.events, metric, scope);
    list.push(label === undefined ? { t, n } : { t, n, label });
  }

  scopes(metric: string): string[] {
    return [...(this.gauges.get(metric)?.keys() ?? []), ...(this.events.get(metric)?.keys() ?? [])];
  }

  /** Gauge points with t >= since, oldest first. */
  points(metric: string, scope: string, since = -Infinity): Point[] {
    const list = this.gauges.get(metric)?.get(scope) ?? [];
    return since === -Infinity ? list : list.filter(p => p.t >= since);
  }

  /** Events with t >= since, oldest first. */
  eventsSince(metric: string, scope: string, since: number): EventPoint[] {
    const list = this.events.get(metric)?.get(scope) ?? [];
    return list.filter(e => e.t >= since);
  }

  prune(now: number): void {
    const cutoff = now - this.retention;
    for (const map of [this.gauges, this.events] as Map<string, Map<string, { t: number }[]>>[]) {
      for (const [metric, scopes] of map) {
        for (const [scope, list] of scopes) {
          // Keep the newest point before the cutoff too: `for` checks need an anchor.
          let i = 0;
          while (i + 1 < list.length && list[i + 1]!.t < cutoff) i++;
          if (i > 0) list.splice(0, i);
          if (list.length === 1 && list[0]!.t < cutoff - this.retention) list.length = 0;
          if (list.length === 0) scopes.delete(scope);
        }
        if (scopes.size === 0) map.delete(metric);
      }
    }
  }

  private list<T>(map: Map<string, Map<string, T[]>>, metric: string, scope: string): T[] {
    let scopes = map.get(metric);
    if (!scopes) map.set(metric, (scopes = new Map()));
    let list = scopes.get(scope);
    if (!list) scopes.set(scope, (list = []));
    return list;
  }
}
