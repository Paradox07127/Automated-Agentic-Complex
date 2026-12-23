import type { LineSeries } from '../../charts';

// Filled by src/bridge/fake/demos/diag.ts; empty in the app.
export const demo: {
  /** The `full` demo's process history. */
  full?: { procHistory: { cpu: LineSeries[]; mem: LineSeries[] } };
} = {};
