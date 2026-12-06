# Writing rules

A rule is one YAML file. Bundled rules live in `rules/<id>/rule.yaml` with test cases in
`rules/<id>/cases/*.json`. Your own rules can go in `~/.agent-fuse/rules/*.yaml`.

```yaml
id: window-flood-agent           # kebab-case, same as the folder name
title: Window flood started by an agent
description: >
  Why this matters, in a sentence or two.
detect:
  metric: windows.count          # what to watch (table below)
  agg: rise                      # last | rise | fall | count
  window: 20s                    # look-back window (rise, fall, count)
  gte: 8                         # trip at or above … (or lte: for at or below)
  exclude_app: [com.apple.dock]  # optional scope filters: scope/exclude_scope (app/exclude_app for windows)
when:
  session_active: true           # default: only while an agent session is live
  descendant_exec: [open, osascript]  # optional: the agent's processes ran one of these recently
action: [pause, notify]          # pause | kill | notify | log
message: "{app} opened {value} windows in {window}"
cooldown: 2m                     # optional; default max(window, for, 1m)
```

## Aggregations

| `agg` | Meaning | Needs |
|---|---|---|
| `last` | the latest value; with `for: 10m` it must hold on every sample for that long | gauge |
| `rise` | latest value minus the lowest value within `window` | gauge |
| `fall` | highest value within `window` minus the latest value | gauge |
| `count` | number of events within `window` | event stream |

Sizes accept `GB`/`MB` (decimal) or `GiB`/`MiB` (binary). Durations accept `ms`, `s`, `m`, `h`.

## Metrics

| Metric | Kind | Scope | Unit |
|---|---|---|---|
| `windows.count` | gauge | app (bundle id on macOS, e.g. `com.apple.finder`) | windows |
| `procs.descendants` | gauge | session | processes |
| `procs.cpu` | gauge | session | percent (100 = one core) |
| `procs.spawned` | events | session | processes |
| `procs.exec` | events | session (label = program name) | — |
| `disk.free` | gauge | global | bytes |
| `fs.deleted` | events | session folder, or `*` for protected folders | files |
| `fs.outside_write` | events | global | files |

Message placeholders: `{value}`, `{threshold}`, `{window}`, `{for}`, `{app}`, `{scope}`, `{metric}`.

## Test cases

Every bundled rule needs at least one case that trips and one that stays quiet. A case is a
timeline of metric samples:

```json
{
  "name": "Finder floods right after the agent runs open",
  "sessions": ["s1"],
  "timeline": [
    { "t": "0s", "gauge": { "metric": "windows.count", "scope": "com.apple.finder", "value": 1 } },
    { "t": "2s", "event": { "metric": "procs.exec", "label": "open" } },
    { "t": "10s", "gauge": { "metric": "windows.count", "scope": "com.apple.finder", "value": 12 } }
  ],
  "expect": { "trip": true, "by": "10s", "sessions": ["s1"] }
}
```

Session-scoped metrics default to the first session; global ones to `*`. Add
`"evaluate_until": "4m"` to keep evaluating after the last sample.

Run them with `npm test`, or `agent-fuse rules --test path/to/rules`.

## Tuning without editing rules

```yaml
# ~/.agent-fuse/config.yaml
interval: 1s
active_window: 15m
protected_roots: [~/Documents, ~/Desktop]
ignore: [my-generated-folder, gen-*]   # never count changes here; a trailing * matches by prefix
rules:
  process-explosion: { gte: 512 }
  outside-writes: { enabled: false }
  window-flood: { action: [notify] }
snapshots:
  on_trip: true        # git snapshot of the project when a trip pauses or stops it (default on)
  every: 0             # also every N minutes while an agent works, e.g. 15m (default off)
  exclude: [~/Secret]  # never snapshot repositories here (~/Library is always excluded)
```

After changing the config, run `agent-fuse restart`. To see how close each rule is right now,
run `agent-fuse top`; to prove the rules fire on this machine, `agent-fuse drill`.
