import type { SWITCH_STAGES } from './switchStages';

/** Filled by src/bridge/fake/demos/character.ts and src/mock/character.ts; empty in the app. */
export const demo: {
  /** The rejection the `switchfail` demo opens on. */
  switchReject?: { id: string; stage: (typeof SWITCH_STAGES)[number]; reason: string };
  /** The 语音记录 lines (voiceLines ids) the demo has already synthesized when the pane opens. */
  voiceHeard?: () => string[];
  /** The 语音记录 line (voiceLines id) the demo opens as the one last pressed. */
  voicePicked?: () => string | null;
} = {};
