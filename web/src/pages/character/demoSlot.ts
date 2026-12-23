import type { SWITCH_STAGES } from './switchStages';

/** Filled by src/bridge/fake/demos/character.ts and src/mock/character.ts; empty in the app. */
export const demo: {
  switchReject?: { id: string; stage: (typeof SWITCH_STAGES)[number]; reason: string };
  voiceHeard?: () => string[];
  voicePicked?: () => string | null;
} = {};
