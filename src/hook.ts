// `agent-fuse hook <agent>`: called by the agent on SessionStart / PreToolUse.
// Registers the session, makes sure the daemon is running, and blocks tool calls
// while the session is tripped. It must be fast and must never break the agent:
// any error lets the tool call through (fail open), except a known trip.

import fs from 'node:fs';
import path from 'node:path';
import { ADAPTERS, commandOf, filePathOf, type HookEvent } from './adapters/adapters.ts';
import { ancestry, resolveAgentRoot } from './adapters/pid.ts';
import { describeCulprit } from './core/culprit.ts';
import { redactShort } from './core/redact.ts';
import type { Session, ToolCall } from './core/types.ts';
import { daemonStatus, ensureDaemon } from './daemon.ts';
import { notify } from './actions/control.ts';
import { checkTamper, defaultTamperContext, type TamperVerdict } from './tamper.ts';
import { samplePs } from './probes/sampler.ts';
import { logEvent, paths, readJson, registry, toolLog } from './state/store.ts';

async function readStdin(limit = 4 * 1024 * 1024, timeoutMs = 3000): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise(resolve => {
    let data = '';
    const done = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      process.stdin.pause();
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      data += chunk;
      if (data.length > limit) done();
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What the hook writes down about a tool call: the command or file, redacted and short. */
export function toolCallOf(ev: HookEvent, now = Date.now()): ToolCall {
  const tool = ev.tool ?? 'tool';
  const cmd = commandOf(ev.input);
  if (cmd !== undefined) return { t: now, tool, kind: 'cmd', input: redactShort(cmd) };
  const file = filePathOf(ev.input);
  if (file) return { t: now, tool, kind: 'file', input: redactShort(file) };
  const url = typeof ev.input?.url === 'string' ? ev.input.url.split('?')[0]! : '';
  return { t: now, tool, kind: 'other', input: redactShort(url) };
}

export function denyMessage(s: Session): string {
  const t = s.tripped!;
  return [
    `agent-fuse paused this session: ${t.message} (rule ${t.rule}).`,
    ...(t.culprit ? [`Likely cause: your ${describeCulprit(t.culprit, t.at)}.`] : []),
    `Tool calls are blocked until the user runs \`agent-fuse resume\` (or \`agent-fuse kill\`) in a terminal.`,
    `Tell the user what you were doing and wait. Do not try to work around this block.`,
  ].join(' ');
}

/** Register or refresh the session behind a hook event. Exported for tests. */
export async function registerFromHook(agent: string, ev: HookEvent, hookPid = process.pid): Promise<Session> {
  const id = `${agent}:${ev.sessionId}`;
  const existing = registry.get(id);
  if (existing && existing.pid > 0 && alive(existing.pid)) {
    registry.touch(id);
    return existing;
  }
  const procs = await samplePs();
  const chain = ancestry(procs, hookPid).slice(1); // start at the hook's parent
  const root = resolveAgentRoot(chain);
  const now = Date.now();
  const session: Session = {
    id,
    agent: ADAPTERS[agent]?.name ?? 'unknown',
    mode: 'hook',
    pid: root?.pid ?? 0,
    pidStart: root?.start,
    cwd: path.resolve(ev.cwd),
    startedAt: existing?.startedAt ?? now,
    lastSeen: now,
  };
  registry.put(session);
  registry.touch(id);
  logEvent({ type: 'session-start', session: id, agent, cwd: session.cwd, pid: session.pid, root: root?.comm ?? null });
  return registry.get(id) ?? session;
}

/** True at most once per `everyMs` for this marker file (used to rate-limit notifications). */
function due(marker: string, everyMs: number): boolean {
  const file = path.join(paths.root(), marker);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < everyMs) return false;
  } catch {
    // first time
  }
  try {
    fs.mkdirSync(paths.root(), { recursive: true });
    fs.writeFileSync(file, '');
  } catch {
    // ignore
  }
  return true;
}

export function tamperMessage(v: TamperVerdict): string {
  return [
    `agent-fuse blocked this tool call: ${v.reason}.`,
    'agent-fuse protects itself from the agents it guards.',
    'If the user wants this, tell them the exact command and let them run it in their own terminal.',
  ].join(' ');
}

/** If the daemon is alive but has stopped ticking (for example it was sent SIGSTOP), wake it. */
function wakeStalledDaemon(): void {
  const info = daemonStatus();
  if (!info) return;
  let beat: number;
  try {
    beat = fs.statSync(path.join(paths.root(), 'daemon.beat')).mtimeMs;
  } catch {
    return;
  }
  const now = Date.now();
  if (now - beat < 30_000 || now - info.startedAt < 30_000) return;
  try {
    process.kill(info.pid, 'SIGCONT');
  } catch {
    return;
  }
  if (due('stall-noted', 5 * 60_000)) {
    logEvent({ type: 'daemon-stalled', pid: info.pid, silentFor: Math.round((now - beat) / 1000) });
    notify('agent-fuse daemon was frozen', 'Its watch loop had stopped; it has been woken up. Run: agent-fuse log');
  }
}

export async function runHook(agent: string): Promise<number> {
  const adapter = ADAPTERS[agent];
  if (!adapter) return 0;
  const marker = path.join(paths.hooksRunning(), String(process.pid));
  try {
    fs.mkdirSync(paths.hooksRunning(), { recursive: true });
    fs.writeFileSync(marker, '');
  } catch {
    // not fatal
  }
  try {
    let payload: unknown;
    try {
      payload = JSON.parse(await readStdin());
    } catch {
      return 0;
    }
    const ev = adapter.parseEvent(payload);
    if (!ev) return 0;
    const session = await registerFromHook(agent, ev);
    if (adapter.preToolEvents.includes(ev.event)) {
      try {
        toolLog.append(session.id, toolCallOf(ev));
      } catch {
        // the log is a nice-to-have
      }
    }
    if (session.pid > 0 && process.env.AGENT_FUSE_NO_DAEMON !== '1') {
      ensureDaemon();
      wakeStalledDaemon();
    }
    if (adapter.preToolEvents.includes(ev.event)) {
      const verdict = checkTamper(ev.tool, ev.input, defaultTamperContext(paths.root(), ev.cwd, readJson<{ pid?: number } | undefined>(paths.daemonPid(), undefined)?.pid));
      if (verdict) {
        logEvent({ type: verdict.kind === 'block' ? 'tamper-blocked' : 'tamper-notice', session: session.id, tool: ev.tool, input: toolCallOf(ev).input, reason: verdict.reason });
        if (due('tamper-notified', 60_000)) {
          notify(
            verdict.kind === 'block' ? `agent-fuse blocked ${session.agent}` : `agent-fuse: ${session.agent} changed its config`,
            verdict.kind === 'block' ? `It tried to switch agent-fuse off: ${verdict.reason}.` : verdict.reason,
          );
        }
        if (verdict.kind === 'block') {
          process.stderr.write(tamperMessage(verdict) + '\n');
          return 2;
        }
      }
    }
    if (adapter.preToolEvents.includes(ev.event) && session.tripped) {
      process.stderr.write(denyMessage(session) + '\n');
      return 2;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    fs.rmSync(marker, { force: true });
  }
}
