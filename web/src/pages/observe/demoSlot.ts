import type { ObsSegment } from './model';

// Filled by src/bridge/fake/demos/observe.ts; empty in the app.
export const demo: {
  /** What the observation events would give in the `full` and `paused` demos. */
  b11?: {
    segments: ObsSegment[];
    pause: { from: number; until: number };
  };
} = {};
