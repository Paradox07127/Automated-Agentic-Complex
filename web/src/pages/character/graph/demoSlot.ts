import type { MotionOverrides } from '../../../bridge';
import type { GraphDraft } from './draft';

/** Filled by src/mock/motionGraphBoard.ts; empty in the app. */
export const demo: {
  /** The drafts the editor opens on over the stored set, oldest first; the last one is the current draft. */
  opened?: (stored: MotionOverrides) => GraphDraft[];
} = {};
