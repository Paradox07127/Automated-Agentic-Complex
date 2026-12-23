// Each plug-in's manual page, guide and tour.
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { voiceInterface } from '../../domain/voiceState';
import type { CodexOpenDetail, CodexShowcaseItem } from './types';

type ShowcaseMeta = Omit<CodexShowcaseItem, 'id'>;

const SHOWCASE_META: Record<PluginId, ShowcaseMeta> = {
  light_ai: {
    docId: 'ai-chat',
    guideId: 'local-models',
    tour: 'teach-model',
  },
  voice: {
    docId: 'voice',
    guideId: 'tts-deploy',
    tour: 'teach-voice',
  },
  dance: {
    docId: 'mmd',
    guideId: 'motion-import',
  },
  card_game: {
    docId: 'card-game',
  },
  screen_reading: {
    docId: 'screen-reading',
  },
  screen_live: {
    docId: 'screen-live',
  },
  screen_awareness: {
    docId: 'screen-awareness',
    guideId: 'browser-extension',
  },
  daily_brief: {
    docId: 'daily-brief',
  },
  personal_agent: {
    docId: 'dispatch-tasks',
  },
  computer_use: {
    docId: 'computer-use',
  },
  harness_bridge: {
    docId: 'other-kernels',
    guideId: 'local-models',
    tour: 'teach-kernel',
  },
  coding_sessions: {
    docId: 'coding-sessions',
  },
  external_access: {
    docId: 'external-agents',
  },
  motion_generation: {
    docId: 'motion-generation',
    guideEntryId: 'motion-generation',
  },
  motion_capture: {
    docId: 'motion-capture',
  },
};

export const SHOWCASE_ITEMS: readonly CodexShowcaseItem[] = PLUGINS.map((p) => ({ id: p.id, ...SHOWCASE_META[p.id] }));

/** What a feature's 部署指南 opens; null for none. The voice guide is GPT-SoVITS's, so Breeze opens its own manual page. */
export function guideOf(item: CodexShowcaseItem, voiceProvider: unknown): CodexOpenDetail | null {
  if (item.id === 'voice' && voiceInterface(voiceProvider) === 'breeze') return { entryId: 'breeze-voice' };
  if (item.guideEntryId) return { entryId: item.guideEntryId };
  return item.guideId ? { guideId: item.guideId } : null;
}
