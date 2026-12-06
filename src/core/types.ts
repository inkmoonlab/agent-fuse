// Shared types. Keep this file free of runtime imports so every module can use it.

export type AgentName = 'claude' | 'codex' | 'gemini' | 'grok' | 'run' | 'unknown';

/** One AI agent session that agent-fuse is guarding. */
export interface Session {
  /** Agent's own session id, or `run-<pid>` for `agent-fuse run`. */
  id: string;
  agent: AgentName;
  /** 'hook' sessions are registered by agent hooks; 'run' sessions by `agent-fuse run`. */
  mode: 'hook' | 'run';
  /** Process id of the agent itself (the root of the session's process tree). */
  pid: number;
  /** Start time of `pid` in seconds since the epoch, to guard against pid reuse. */
  pidStart?: number;
  cwd: string;
  startedAt: number;
  lastSeen: number;
  /** Process that owns the watcher for this session (the `agent-fuse run` process). */
  owner?: number;
  /** Present while a rule has tripped for this session and the user has not resumed. */
  tripped?: TripRecord;
}

export interface TripRecord {
  rule: string;
  message: string;
  at: number;
  actions: Action[];
  /** The agent's tool call that most likely caused the trip, when one can be found. */
  culprit?: Culprit;
  /** Where file changes happened (file rules): folders with counts, and a few example paths. */
  files?: FileSummary;
  /** Git snapshot of the session's project taken when the rule tripped. */
  snapshot?: SnapshotInfo;
}

/** One tool call an agent made, as recorded by the hook (redacted). */
export interface ToolCall {
  /** When the hook saw it (ms). */
  t: number;
  tool: string;
  /** 'cmd' for shell commands, 'file' for file edits/reads, 'other' otherwise. */
  kind: 'cmd' | 'file' | 'other';
  /** Short, redacted description: the command, or the file path. */
  input: string;
}

export interface Culprit extends ToolCall {
  /** 'process': its process tree is the one that grew; 'recent': the last fitting call before the trip. */
  how: 'process' | 'recent';
}

export interface FileSummary {
  total: number;
  folders: { dir: string; n: number }[];
  examples: string[];
}

export interface SnapshotInfo {
  repo: string;
  ref: string;
  commit: string;
  files: number;
  /** True when some changes were left out (size limits). */
  partial: boolean;
  at: number;
}

/** A process as seen by a probe. */
export interface ProcInfo {
  pid: number;
  ppid: number;
  /** Executable name (basename) or path, as the platform reports it. */
  comm: string;
  /** Start time in seconds since the epoch (may be approximate). */
  start: number;
  uid?: number;
  /** Total CPU time used so far, in nanoseconds. */
  cpuNs?: number;
}

/** One sample of the machine, taken by the probes at time `t` (ms). */
export interface Snapshot {
  t: number;
  procs?: ProcInfo[];
  /** Window count per application (bundle id on macOS). Absent when the platform cannot count windows. */
  windows?: Record<string, number>;
  /** Display name for each key in `windows`. */
  apps?: Record<string, string>;
  /** Free bytes on the volume that holds the user's home directory. */
  diskFree?: number;
}

export type Action = 'pause' | 'kill' | 'notify' | 'log';
export type Aggregation = 'last' | 'rise' | 'fall' | 'count';

export interface Detect {
  metric: string;
  agg: Aggregation;
  /** Look-back window in ms for rise/fall/count. */
  window: number;
  gte?: number;
  lte?: number;
  /** For `last`: the condition must hold on every sample for this long (ms). */
  for?: number;
  /** Only these scopes (for windows.count: application names). */
  scope?: string[];
  /** Never these scopes. */
  excludeScope?: string[];
}

export interface When {
  /** Require at least one live agent session (default true). */
  sessionActive: boolean;
  /** Require a session's descendants to have run one of these programs within the window. */
  descendantExec?: string[];
}

export interface Rule {
  id: string;
  title: string;
  description: string;
  detect: Detect;
  when: When;
  actions: Action[];
  message: string;
  /** After tripping, stay quiet this long for the same scope (ms). */
  cooldown: number;
  enabled: boolean;
  /** Where the rule was loaded from, for error messages. */
  source?: string;
}

/** What the engine reports when a rule fires. */
export interface Trip {
  rule: Rule;
  scope: string;
  value: number;
  /** Sessions to act on. */
  sessions: string[];
  message: string;
  at: number;
}

export interface Clock {
  now(): number;
}
