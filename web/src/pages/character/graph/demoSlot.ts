import type { MotionOverrides } from '../../../bridge';
import type { GraphDraft } from './draft';

/** Filled by src/mock/motionGraphBoard.ts; empty in the app. */
export const demo: {
  opened?: (stored: MotionOverrides) => GraphDraft[];
} = {};
