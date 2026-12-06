# Security

agent-fuse runs on your machine with your permissions, reads process lists and file events,
and sits in your agents' hooks. Problems in any of that are worth reporting privately first.

## Reporting

Use GitHub's private reporting: **Security → Report a vulnerability** on this repository
(or [this link](https://github.com/inkmoonlab/agent-fuse/security/advisories/new)). Please do
not open a public issue for something that could be abused before a fix is out.

Include what you did, what happened, the agent-fuse version and OS, and the smallest command or
hook payload that shows it. The maintainer aims to answer within a week.

## What counts

- A hook payload or config that makes agent-fuse run commands, read or write files it should
  not, or crash the agent.
- agent-fuse sending anything off the machine (it should make no network requests at all).
- Secrets reaching the tool-call log, a report or a notification unmasked.
- A way for an agent to switch agent-fuse off that is not in the known limits below.

## Known limits (not vulnerabilities)

The README says it plainly: tamper protection stops accidents and naive workarounds, not a
determined attacker. These are known and listed so nobody spends time reporting them:

- a script written to disk and run later is not parsed;
- commands that pass the target through another program (`xargs kill …`) or change directory
  first (`cd ~ && rm -rf .agent-fuse`);
- an agent's own scripting (Python, Node) editing files directly;
- stopping every process of a kind (`pkill node`): the daemon dies, but a paused session stays
  blocked and the next tool call restarts the daemon.

Better detection for any of these is welcome as a normal pull request.
