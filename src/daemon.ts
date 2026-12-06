// The background watcher for hook-registered sessions. Hooks start it on demand;
// it exits by itself after a while with no live sessions.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { notify } from './actions/control.ts';
import { ADAPTERS, isInstalled } from './adapters/adapters.ts';
import { loadAllRules, loadConfig } from './config.ts';
import { createSampler, detectCapabilities } from './probes/sampler.ts';
import { logEvent, paths, readJson, registry, writeJsonAtomic } from './state/store.ts';
import type { Session } from './core/types.ts';
import { Watcher } from './watcher.ts';

const IDLE_EXIT_MS = 10 * 60_000;

interface DaemonInfo {
  pid: number;
  startedAt: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function daemonStatus(): DaemonInfo | undefined {
  const info = readJson<DaemonInfo | undefined>(paths.daemonPid(), undefined);
  return info && alive(info.pid) ? info : undefined;
}

export function cliEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const ext = path.extname(fileURLToPath(import.meta.url));
  return path.join(here, `cli${ext}`);
}

/** Agents that have live hook sessions but no agent-fuse hook in their settings any more. */
export function missingHooks(live: Session[], home: string): string[] {
  const agents = new Set(live.filter(s => s.mode === 'hook').map(s => s.agent));
  return [...agents].filter(a => ADAPTERS[a] && !isInstalled(ADAPTERS[a]!, home));
}

/** Ask the running daemon to stop and wait for it to exit. True when none is left running. */
export async function stopDaemon(timeoutMs = 5000): Promise<boolean> {
  const info = daemonStatus();
  if (!info) return true;
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch {
    return !alive(info.pid);
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!alive(info.pid)) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return !alive(info.pid);
}

/** Start the daemon in the background if it is not running. Returns quickly. */
export function ensureDaemon(): void {
  if (daemonStatus()) return;
  // A pid file without a live process means the daemon died without stopping cleanly.
  const stale = readJson<DaemonInfo | undefined>(paths.daemonPid(), undefined);
  if (stale) logEvent({ type: 'daemon-died', pid: stale.pid });
  fs.mkdirSync(paths.root(), { recursive: true });
  const log = fs.openSync(paths.daemonLog(), 'a');
  const child = spawn(process.execPath, [...process.execArgv, cliEntry(), 'daemon'], {
    detached: true,
    stdio: ['ignore', log, log],
    env: process.env,
  });
  child.unref();
  fs.closeSync(log);
}

/** A `run` session is the daemon's business only if its `agent-fuse run` process died. */
export function daemonOwns(s: Session): boolean {
  if (s.mode === 'hook') return true;
  return s.owner === undefined || !alive(s.owner);
}

export async function runDaemon(): Promise<void> {
  const existing = daemonStatus();
  if (existing && existing.pid !== process.pid) {
    console.error(`agent-fuse daemon already running (pid ${existing.pid})`);
    return;
  }
  writeJsonAtomic(paths.daemonPid(), { pid: process.pid, startedAt: Date.now() } satisfies DaemonInfo);

  const { config, errors: configErrors } = loadConfig();
  const { rules, errors: ruleErrors } = loadAllRules(config);
  for (const e of [...configErrors, ...ruleErrors]) console.error(`agent-fuse: ${e}`);
  const caps = await detectCapabilities();
  logEvent({ type: 'daemon-start', pid: process.pid, rules: rules.filter(r => r.enabled).map(r => r.id), caps });

  const watcher = new Watcher({ sampler: createSampler(caps), rules, config, owns: daemonOwns, live: 'daemon' });
  let lastLive = Date.now();
  let stopping = false;

  const stop = (why: string) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    watcher.close();
    const info = readJson<DaemonInfo | undefined>(paths.daemonPid(), undefined);
    if (info?.pid === process.pid) fs.rmSync(paths.daemonPid(), { force: true });
    logEvent({ type: 'daemon-stop', pid: process.pid, why });
  };

  const beat = path.join(paths.root(), 'daemon.beat');
  const hookWarned = new Set<string>();
  let lastHookCheck = 0;
  const timer = setInterval(async () => {
    try {
      await watcher.tick();
    } catch (e) {
      console.error(`agent-fuse: tick failed: ${(e as Error).stack}`);
    }
    // Heartbeat: hooks wake the daemon if this stops moving (e.g. someone sent it SIGSTOP).
    try {
      const now = new Date();
      fs.utimesSync(beat, now, now);
    } catch {
      try {
        fs.writeFileSync(beat, '');
      } catch {
        // ignore
      }
    }
    // Someone removed our hook from an agent that is still running: say so once.
    if (Date.now() - lastHookCheck > 30_000) {
      lastHookCheck = Date.now();
      for (const agent of missingHooks(watcher.liveSessions, os.homedir())) {
        const adapter = ADAPTERS[agent]!;
        if (hookWarned.has(agent)) continue;
        hookWarned.add(agent);
        logEvent({ type: 'hook-removed', agent, settings: adapter.settingsPath(os.homedir()) });
        notify(`agent-fuse hook removed from ${agent}`, `New ${agent} tool calls are no longer checked. Run: agent-fuse install ${agent}`);
      }
    }
    if (watcher.liveSessions.length > 0 || registry.list().some(s => s.tripped)) lastLive = Date.now();
    if (Date.now() - lastLive > IDLE_EXIT_MS) stop('idle');
  }, config.interval);

  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (stopping) {
        clearInterval(check);
        resolve();
      }
    }, 200);
  });
}
