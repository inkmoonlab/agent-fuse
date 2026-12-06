// agent-fuse as a library. The command line is `agent-fuse`; this is for code that starts
// agents itself (frameworks, test harnesses, CI scripts). See src/guard.ts.

export { guard } from './guard.ts';
export type { Fuse, GuardOptions, GuardTrip, RuleOverride } from './guard.ts';
export type { Heat } from './core/engine.ts';
export { VERSION } from './version.ts';
