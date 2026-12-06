# Contributing to agent-fuse

Thanks for helping keep agents from wrecking people's machines. Good first contributions:

- **A new rule** — one folder in `rules/` with `rule.yaml` and test cases that trip and stay
  quiet. See [docs/RULES.md](docs/RULES.md).
- **An agent adapter** — Gemini CLI, Grok Build, OpenCode … Add an entry to
  `src/adapters/adapters.ts` (settings file, hook events, payload parser) and tests with a
  real recorded hook payload.
- **Linux probes** — process tree from `/proc`, file events with inotify, notifications.
- **Docs** — clearer explanations, translations, recordings of real incidents (redacted; an
  `agent-fuse report` is a good start).
- **Tamper cases** — a command an agent could use to switch agent-fuse off that is not caught,
  or a harmless one that is: add it to `test/fixtures/hook-corpus-tamper.json`.

## Setup

You need Node.js 22.18 or newer (tests run TypeScript directly) and, on macOS, the Xcode
command line tools for the helper.

```bash
npm install
npm run build:probe   # macOS only
npm test
npm run typecheck
```

If agent-fuse's hook on your machine points at your checkout, build with
`sh scripts/safe-build.sh` instead of `npm run build`: it runs the tests and the hook corpus
first and only then replaces `dist/`, so a broken build never reaches your running agents.
Then `agent-fuse restart`.

The README demo (`docs/demo.svg`) is recorded from a real run, not drawn: after a change to
what `run`, `status` or `kill` print, re-record it with
`node scripts/demo/record.mjs docs/demo.json && node scripts/demo/render-svg.mjs docs/demo.json docs/demo.svg`
(it uses a temporary home and about 30 short-lived processes).

## Ground rules for tests

- Tests must never touch the real `~/.claude`, `~/.codex` or `~/.agent-fuse`: set
  `AGENT_FUSE_HOME` and a temporary home.
- Create files and processes only inside a temporary folder, and keep process trees small
  (under 50). Start them in their own process group so cleanup can kill the whole group.
- Never open GUI windows in automated tests. Set `AGENT_FUSE_NO_NOTIFY=1`.
- Every behaviour change comes with a test that fails without it.

## Pull requests

Small and focused. Describe the real-world situation the change handles. We review
substance: trivial or automated changes (whitespace, mass renames) will be closed.
