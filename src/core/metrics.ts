// The catalogue of metrics a rule can watch. Adding a metric means adding it here,
// producing it in the recorder or a probe, and documenting it in docs/RULES.md.

export type MetricKind = 'gauge' | 'events';

export interface MetricInfo {
  kind: MetricKind;
  /** What a scope means for this metric. */
  scope: 'app' | 'session' | 'global' | 'session-or-global';
  unit: 'count' | 'bytes' | 'percent';
  summary: string;
}

export const METRICS: Record<string, MetricInfo> = {
  'windows.count': {
    kind: 'gauge',
    scope: 'app',
    unit: 'count',
    summary: 'Number of normal windows an application has open (macOS).',
  },
  'procs.descendants': {
    kind: 'gauge',
    scope: 'session',
    unit: 'count',
    summary: 'Live processes under the agent (not counting the agent itself).',
  },
  'procs.cpu': {
    kind: 'gauge',
    scope: 'session',
    unit: 'percent',
    summary: "CPU used by the agent's descendants; 100 means one full core.",
  },
  'procs.spawned': {
    kind: 'events',
    scope: 'session',
    unit: 'count',
    summary: 'New processes started under the agent.',
  },
  'procs.exec': {
    kind: 'events',
    scope: 'session',
    unit: 'count',
    summary: 'Programs started under the agent; the event label is the program name.',
  },
  'disk.free': {
    kind: 'gauge',
    scope: 'global',
    unit: 'bytes',
    summary: 'Free space on the volume holding your home directory.',
  },
  'fs.deleted': {
    kind: 'events',
    scope: 'session-or-global',
    unit: 'count',
    summary: "Files deleted inside a session's folder (scope = session) or in protected folders (scope = *).",
  },
  'fs.outside_write': {
    kind: 'events',
    scope: 'global',
    unit: 'count',
    summary: 'Files created or changed in protected folders outside every active session folder.',
  },
};

export const GLOBAL_SCOPE = '*';
