// Takes snapshots of the machine: processes, window counts (macOS helper) and free disk.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcInfo, Snapshot } from '../core/types.ts';

export type Sampler = () => Promise<Snapshot>;

export interface Capabilities {
  platform: NodeJS.Platform;
  helper?: string;
  windows: boolean;
  procs: 'helper' | 'ps' | 'none';
  cpu: boolean;
  disk: boolean;
  notes: string[];
}

function run(file: string, args: string[], timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * Where the macOS helper lives: an env override, else the universal binary that ships in the
 * npm package (built by `npm run build:probe`, the same path in a checkout).
 */
export function locateHelper(): string | undefined {
  const candidates: string[] = [];
  if (process.env.AGENT_FUSE_PROBE) candidates.push(process.env.AGENT_FUSE_PROBE);
  if (process.platform === 'darwin') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, '..', '..', 'native', 'darwin', '.build', 'fuse-probe'));
  }
  return candidates.find(c => {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function diskFree(dir = os.homedir()): number | undefined {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

interface HelperOutput {
  t: number;
  windows?: Record<string, number>;
  apps?: Record<string, string>;
  procs?: [number, number, string, number, number, number | null][];
}

export function parseHelperLine(line: string): Snapshot {
  const raw = JSON.parse(line) as HelperOutput;
  const snap: Snapshot = { t: raw.t };
  if (raw.windows) snap.windows = raw.windows;
  if (raw.apps) snap.apps = raw.apps;
  if (raw.procs) {
    snap.procs = raw.procs.map(([pid, ppid, comm, start, uid, cpu]) => {
      const p: ProcInfo = { pid, ppid, comm, start, uid };
      if (cpu !== null) p.cpuNs = cpu;
      return p;
    });
  }
  return snap;
}

/** "[[dd-]hh:]mm:ss[.ff]" -> seconds (BSD ps `etime`/`time`). */
export function parseClock(s: string): number {
  let days = 0;
  let rest = s.trim();
  const dash = rest.indexOf('-');
  if (dash >= 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(':').map(Number);
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return days * 86400 + secs;
}

/**
 * Parse `ps` output. macOS: `ps -axo pid=,ppid=,uid=,etime=,time=,comm=`.
 * Linux:  `ps -eo pid=,ppid=,uid=,etimes=,times=,comm=`.
 * `comm` is last because on macOS it can be a path with spaces.
 */
export function parsePs(out: string, nowSec: number, linux: boolean): ProcInfo[] {
  const procs: ProcInfo[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const elapsed = linux ? Number(m[4]) : parseClock(m[4]!);
    const cpu = linux ? Number(m[5]) : parseClock(m[5]!);
    procs.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      uid: Number(m[3]),
      comm: m[6]!,
      // ps only gives elapsed time; round so the same process keeps the same start.
      start: Math.round(nowSec - elapsed),
      cpuNs: cpu * 1e9,
    });
  }
  return procs;
}

export async function samplePs(): Promise<ProcInfo[]> {
  const linux = process.platform === 'linux';
  const args = linux ? ['-eo', 'pid=,ppid=,uid=,etimes=,times=,comm='] : ['-axo', 'pid=,ppid=,uid=,etime=,time=,comm='];
  const out = await run('ps', args);
  return parsePs(out, Date.now() / 1000, linux);
}

/** Check what this machine lets us observe. */
export async function detectCapabilities(): Promise<Capabilities> {
  const caps: Capabilities = { platform: process.platform, windows: false, procs: 'none', cpu: false, disk: diskFree() !== undefined, notes: [] };
  const helper = process.platform === 'darwin' ? locateHelper() : undefined;
  if (helper) {
    caps.helper = helper;
    try {
      const st = JSON.parse(await run(helper, ['--selftest'])) as Record<string, unknown>;
      caps.windows = st.windows === true;
      if (st.procs === true) caps.procs = 'helper';
      caps.cpu = st.cpu === true;
      if (st.windows === true && st.windowOwnerNames !== true) caps.notes.push('Window owners are hidden; window rules match on process ids only.');
    } catch (e) {
      caps.notes.push(`The macOS helper failed its self-test: ${(e as Error).message}`);
    }
  } else if (process.platform === 'darwin') {
    caps.notes.push('The macOS helper (fuse-probe) was not found, so window rules are off. Reinstall agent-fuse or run `npm run build:probe`.');
  } else {
    caps.notes.push(`Window counting is not supported on ${process.platform} yet.`);
  }
  if (caps.procs === 'none') {
    try {
      await samplePs();
      caps.procs = 'ps';
      caps.cpu = true;
    } catch (e) {
      caps.notes.push(`Could not list processes: ${(e as Error).message}`);
    }
  }
  return caps;
}

export function createSampler(caps: Capabilities, diskPath = os.homedir()): Sampler {
  return async () => {
    let snap: Snapshot = { t: Date.now() };
    if (caps.helper && (caps.windows || caps.procs === 'helper')) {
      const args = ['--once'];
      if (!caps.windows) args.push('--no-windows');
      if (caps.procs !== 'helper') args.push('--no-procs');
      try {
        snap = parseHelperLine((await run(caps.helper, args)).trim().split('\n')[0]!);
      } catch {
        // A failed sample is skipped; the next tick tries again.
      }
    }
    if (caps.procs === 'ps') {
      try {
        snap.procs = await samplePs();
      } catch {
        // skip
      }
    }
    if (caps.disk) {
      const free = diskFree(diskPath);
      if (free !== undefined) snap.diskFree = free;
    }
    return snap;
  };
}
