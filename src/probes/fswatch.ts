// Watches folders for deletes and writes (FSEvents on macOS via fs.watch).
// Paths under ignored names (node_modules, .git, caches, build output) never count.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GLOBAL_SCOPE } from '../core/metrics.ts';

/**
 * Folder names whose changes never count. A name matches one path segment exactly; a name
 * ending in `*` matches by prefix (`dist-*` covers `dist-nexus`). Build tools empty their
 * output folders before every build, which looks exactly like a mass delete.
 */
export const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  '.DS_Store',
  // caches and tool folders
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
  'target',
  'DerivedData',
  '.build',
  // build output (several configs often write dist-web, dist-nexus, dist_ios ...)
  'dist',
  'dist-*',
  'dist_*',
  'build',
  'out',
  'coverage',
  '.Trash',
  'Library',
];

export interface FsSink {
  (metric: 'fs.deleted' | 'fs.outside_write', scope: string, t: number, label?: string): void;
}

export interface WatchTargets {
  /** session id -> project folder */
  sessions: Map<string, string>;
  /** Folders whose changes count even outside any session folder. */
  protectedRoots: string[];
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isIgnored(file: string, ignore: string[]): boolean {
  const parts = file.split(path.sep);
  return ignore.some(name => (name.endsWith('*') ? parts.some(part => part.startsWith(name.slice(0, -1))) : parts.includes(name)));
}

/**
 * Decide where a change belongs. Returns the session whose folder holds the file
 * (deepest folder wins), GLOBAL_SCOPE for protected folders, or undefined.
 */
export function classify(file: string, targets: WatchTargets): { scope: string; inSession: boolean } | undefined {
  let best: { id: string; depth: number } | undefined;
  for (const [id, dir] of targets.sessions) {
    if (inside(file, dir) && (!best || dir.length > best.depth)) best = { id, depth: dir.length };
  }
  if (best) return { scope: best.id, inSession: true };
  if (targets.protectedRoots.some(r => inside(file, r))) return { scope: GLOBAL_SCOPE, inSession: false };
  return undefined;
}

/** Folders to watch: protected roots plus session folders not already covered. Never $HOME itself. */
export function watchRoots(targets: WatchTargets, home = os.homedir()): string[] {
  const roots = new Set<string>();
  for (const r of targets.protectedRoots) roots.add(path.resolve(r));
  for (const dir of targets.sessions.values()) {
    const d = path.resolve(dir);
    if (d === home || inside(home, d)) continue; // a session at or above $HOME: rely on protected roots
    if ([...roots].some(r => inside(d, r))) continue;
    roots.add(d);
  }
  // Drop roots nested inside other roots.
  return [...roots].filter(r => ![...roots].some(o => o !== r && inside(r, o)));
}

export class FsWatcher {
  private watchers = new Map<string, fs.FSWatcher>();
  private recent = new Map<string, number>();
  private targets: WatchTargets = { sessions: new Map(), protectedRoots: [] };
  private sink: FsSink;
  private ignore: string[];
  private now: () => number;

  constructor(sink: FsSink, ignore = DEFAULT_IGNORE, now = () => Date.now()) {
    this.sink = sink;
    this.ignore = ignore;
    this.now = now;
  }

  update(targets: WatchTargets): void {
    this.targets = targets;
    const want = new Set(watchRoots(targets).filter(r => fs.existsSync(r)));
    for (const [root, w] of this.watchers) {
      if (!want.has(root)) {
        w.close();
        this.watchers.delete(root);
      }
    }
    for (const root of want) {
      if (this.watchers.has(root)) continue;
      try {
        const w = fs.watch(root, { recursive: true, persistent: false }, (type, name) => {
          if (name) this.onChange(type, path.join(root, name.toString()));
        });
        w.on('error', () => {
          w.close();
          this.watchers.delete(root);
        });
        this.watchers.set(root, w);
      } catch {
        // Folder vanished or cannot be watched; try again on the next update.
      }
    }
  }

  roots(): string[] {
    return [...this.watchers.keys()];
  }

  close(): void {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
  }

  /** Exposed for tests. */
  onChange(type: string, file: string): void {
    if (isIgnored(file, this.ignore)) return;
    const where = classify(file, this.targets);
    if (!where) return;
    const t = this.now();
    let exists = true;
    try {
      fs.lstatSync(file);
    } catch {
      exists = false;
    }
    // Coalesce duplicate events for the same file in the same state (FSEvents often repeats them).
    const key = `${exists ? 'present' : 'gone'}:${file}`;
    if ((this.recent.get(key) ?? -Infinity) > t - 200) return;
    this.recent.set(key, t);
    if (this.recent.size > 50_000) this.recent.clear();

    if (!exists) {
      this.sink('fs.deleted', where.scope, t, file);
    } else if (!where.inSession) {
      this.sink('fs.outside_write', GLOBAL_SCOPE, t, file);
    }
  }
}
