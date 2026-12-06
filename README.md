# agent-fuse

[![ci](https://github.com/inkmoonlab/agent-fuse/actions/workflows/ci.yml/badge.svg)](https://github.com/inkmoonlab/agent-fuse/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@inkmoonlab/agent-fuse)](https://www.npmjs.com/package/@inkmoonlab/agent-fuse)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

English · [繁體中文](README.zh-TW.md)

**A circuit breaker for local AI coding agents.** When Claude Code, Codex or any other agent
starts wrecking your machine — hundreds of windows, a fork storm, a disk filling up, a mass
delete — agent-fuse **pauses the work** and tells you. You decide whether to resume or stop it.

> An agent's background script made macOS open **329 Finder windows**. Finder ballooned to
> 4.3 GB and the Mac froze. The rule "never open Finder windows" was right there in the
> agent's instructions. Prompt rules are advice; agent-fuse is a fuse.

![A script under agent-fuse starts 30 processes and is paused; a second terminal shows the paused session and stops it](docs/demo.svg)

<sub>Recorded from a real run by `scripts/demo/record.mjs`, with `process-explosion` lowered to 20
processes so the demo stays small (the default is 256).</sub>

## What it watches

| Rule | Trips when | Default action |
|---|---|---|
| `window-flood-agent` | an app gains 8+ windows in 20 s right after the agent ran `open`/`osascript` | pause + notify |
| `window-flood` | an app gains 25+ windows in 30 s while an agent is running | pause + notify |
| `window-pileup` | an app gains 60+ windows within 10 minutes while an agent is running | pause + notify |
| `process-explosion` | the agent has 256+ live child processes | pause + notify |
| `spawn-storm` | the agent starts 300+ processes in 10 s | pause + notify |
| `disk-floor` | free disk space drops below 2 GB | pause + notify |
| `disk-drain` | free disk space drops by 10 GB within a minute | pause + notify |
| `mass-delete` | 500+ files deleted in 10 s (not counting `node_modules`, `.git`, caches) | pause + notify |
| `outside-writes` | 300+ files changed in protected folders outside the agent's project in a minute | notify |
| `cpu-runaway` | the agent's processes keep 3+ cores busy for 10 minutes | notify |

Every rule is a small YAML file with test cases; see [docs/RULES.md](docs/RULES.md). Change a
threshold or turn a rule off in `~/.agent-fuse/config.yaml`.

## How "pause" works

- **Hooked agents (Claude Code, Codex):** agent-fuse stops (`SIGSTOP`) the processes the agent
  started — the build, the script, the runaway loop — and blocks the agent's next tool call
  with a message telling it to wait for you. The agent itself stays responsive and can explain
  what it was doing.
- **`agent-fuse run -- <command>`:** for any agent or script without hooks. The whole command is
  paused.
- `agent-fuse resume` continues everything exactly where it stopped. `agent-fuse kill <session>`
  ends it.
- Paused processes are written to disk before they are stopped, so nothing is left frozen if
  agent-fuse itself crashes (`agent-fuse doctor` finds and fixes leftovers).
- After you resume, a rule only fires again once its condition has cleared, so you are not
  paused twice for the same problem.

## What you get when it trips

- **The likely cause.** The hook remembers the agent's recent tool calls (secrets masked), so
  the notification, `agent-fuse status` and the agent's own block message say which command
  most likely did it ("Likely: Bash: `open ~/Desktop/*` (12s before)"). File rules also say
  which folders were hit.
- **A snapshot of the project.** When a trip pauses or stops work in a git repository,
  agent-fuse records the working tree (including untracked files) under
  `refs/agent-fuse/snapshots/…` without touching your branches, index or files.
  `agent-fuse snapshots` lists them and shows how to diff or restore.
- **An incident report.** `agent-fuse report` writes a Markdown report of the latest trip: the
  rule, the likely cause, the agent's tool calls in the five minutes before, what agent-fuse did
  and what happened next. Home paths become `~` and secrets are masked, ready to paste into an
  issue (read it first).

## The agent cannot switch it off

An agent that is stopped by the fuse may try to remove it. The hook refuses tool calls that
would: running `agent-fuse uninstall | resume | kill`, killing the daemon, deleting or
overwriting `~/.agent-fuse`, removing the hook from the agent's settings, or setting
`disableAllHooks`. Edits to `config.yaml` are allowed but you get a notification. The daemon
also notices if it was frozen, killed, or if a hook disappeared. This stops accidents and naive
workarounds, not a determined attacker: a script written to disk and run later is not parsed.

## Install

Needs macOS 13 or newer and Node.js 22 or newer.

```bash
npm install -g @inkmoonlab/agent-fuse
agent-fuse install        # adds the hook to Claude Code and Codex (backs up your settings first)
agent-fuse doctor         # shows what agent-fuse can see on this machine
```

Codex asks you to trust a new hook once in its hook settings. New agent sessions are guarded
from then on. Without hooks:

```bash
agent-fuse run -- claude
agent-fuse run -- ./my-long-agent-script.sh
```

## Commands

```
agent-fuse status            sessions, trips (with the likely cause) and paused processes
agent-fuse resume [session]  continue paused work and unblock the agent
agent-fuse kill <session>    stop a session's work for good
agent-fuse top [--once]      live view: sessions, and how close each rule is to tripping
agent-fuse report [n]        Markdown incident report of the latest (or nth latest) trip
agent-fuse snapshots [dir]   git snapshots taken at trips, and how to restore them
agent-fuse drill             fire drill: prove, on this machine, that the fuse trips, pauses and blocks
agent-fuse log               recent trips and actions
agent-fuse doctor            what agent-fuse can see here, and leftovers to fix
agent-fuse restart           restart the daemon after an upgrade or config change
agent-fuse rules [--test]    list rules or run their test cases
agent-fuse uninstall         remove the hooks again
```

`agent-fuse drill` is safe to run any time: it uses temporary folders and lowered limits (a
dozen sleeping processes, 80 empty files, one busy core for a few seconds), checks that the
processes really stop, then runs the hook command your agents use against a throwaway state
folder. It opens no windows and does not fill the disk.

## In CI: the GitHub Action

Agents increasingly run unattended in CI. Put the fuse around them; a trip kills the command,
fails the step with an annotation and writes the incident report to the job summary.

```yaml
- uses: actions/setup-node@v7
  with: { node-version: 24 }
- uses: inkmoonlab/agent-fuse@v0
  with:
    run: ./scripts/run-agent.sh   # whatever starts your agent
    on-trip: kill          # or notify (a warning) / pause
    rules: process-explosion,spawn-storm,mass-delete,disk-floor   # optional
```

Outputs: `tripped`, `rule`, `message`, `exit-code`. `on-trip` applies to the rules that pause
or stop by default (or that you list in `rules`); `cpu-runaway` and `outside-writes`, which
long builds can trip legitimately, stay warnings. Outside GitHub the same options work on the
command line: `agent-fuse run --on-trip kill --fail-on-trip -- <command>`.

## As a library

For agent frameworks and test harnesses that start agents themselves:

```ts
import { guard } from '@inkmoonlab/agent-fuse';

const agent = spawn('codex', ['exec', task]);
const fuse = await guard({
  pid: agent.pid,                       // watch this process tree (default: your own process)
  overrides: { 'mass-delete': { gte: 100 } },
  onTrip: t => console.warn(`agent-fuse: ${t.message} (${t.culprit ?? 'cause unknown'})`),
});
// … fuse.heat(), await fuse.nextTrip(), await fuse.resume(), await fuse.kill()
await fuse.stop();                      // continues anything still paused
```

It uses only the bundled rules by default (repeatable whatever the user's config says), takes
no snapshots and shows no notifications unless asked. Guarded trees appear in
`agent-fuse status`, so `agent-fuse resume` works on them too. Watching your own process
pauses your children, never your process itself.

## Platform support

| | macOS | Linux | Windows |
|---|---|---|---|
| processes, CPU, disk, file events | ✅ | 🚧 processes work (CI self-test on Ubuntu); file events untested ([help wanted](CONTRIBUTING.md)) | — |
| window counting | ✅ (no Screen Recording permission needed) | — | — |
| Claude Code hooks | ✅ | untested | — |
| Codex hooks | 🚧 installed; not yet checked against a live Codex session | untested | — |
| `run`, library | ✅ | `run` ✅ (CI self-test); library untested | — |
| GitHub Action | ✅ (self-test on every push) | ✅ (self-test on ubuntu-latest) | — |
| Gemini CLI / Grok Build hooks | 🚧 good first issue | 🚧 | — |

On macOS a tiny read-only helper (`fuse-probe`, a small Swift program in `native/darwin`) counts
windows per app and lists processes. It ships in the npm package as a universal binary (Apple
silicon and Intel), never opens a window and needs no special permission.

## Privacy

Everything stays on your machine. agent-fuse makes no network requests. Its state lives in
`~/.agent-fuse` (sessions, a JSON-lines event log capped at about 10 MB, backups of settings it
changed). The per-session tool-call log keeps the last ~200 calls, is readable only by you, and
has secrets masked before it is written.

## Contributing

New rules, agent adapters and Linux support are the most useful contributions; each is a small,
self-contained PR with tests. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
