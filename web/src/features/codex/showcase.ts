// Each plug-in's manual page, guide and tour.
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { voiceInterface } from '../../../../protocol/ui-bridge/services.mts';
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
    tour: 'teach-voice',
  },
  dance: {
    docId: 'mmd',
    guideId: 'motion-import',
  },
  game_dailies: {
    docId: 'game-dailies',
  },
  card_game: {
    docId: 'card-game',
  },
  water_play: {
    docId: 'water-play',
  },
  garment_pull: {
    docId: 'look-and-motion',
  },
  screen_reading: {
    docId: 'screen-reading',
  },
  screen_live: {
    docId: 'screen-live',
  },
  watch_together: {
    docId: 'watch-together',
  },
  screen_awareness: {
    docId: 'screen-awareness',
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
  coding_sessions: {
    docId: 'coding-sessions',
  },
  external_access: {
    docId: 'external-agents',
  },
  motion_generation: {
    docId: 'motion-generation',
  },
  motion_capture: {
    docId: 'motion-capture',
  },
};

export const SHOWCASE_ITEMS: readonly CodexShowcaseItem[] = PLUGINS.map((p) => ({ id: p.id, ...SHOWCASE_META[p.id] }));

/** What a feature's 部署指南 opens; null for none. Of the voice engines only Breeze has one, a manual page. */
export function guideOf(item: CodexShowcaseItem, voiceProvider: unknown): CodexOpenDetail | null {
  if (item.id === 'voice' && voiceInterface(voiceProvider) === 'breeze') return { entryId: 'breeze-voice' };
  return item.guideId ? { guideId: item.guideId } : null;
}
