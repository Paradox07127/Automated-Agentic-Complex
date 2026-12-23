// What each plug-in is for, its manual page and its guide.
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { voiceInterface } from '../../domain/voiceState';
import type { CodexOpenDetail, CodexShowcaseItem, SetupTier } from './types';

type ShowcaseMeta = Pick<CodexShowcaseItem, 'goal' | 'docId' | 'guideId' | 'guideEntryId' | 'tour'>;

const SHOWCASE_META: Record<PluginId, ShowcaseMeta> = {
  light_ai: {
    goal: 'companion',
    docId: 'ai-chat',
    guideId: 'local-models',
    tour: 'teach-model',
  },
  voice: {
    goal: 'companion',
    docId: 'voice',
    guideId: 'tts-deploy',
    tour: 'teach-voice',
  },
  dance: {
    goal: 'creative',
    docId: 'mmd',
    guideId: 'motion-import',
    tour: 'teach-dance',
  },
  card_game: {
    goal: 'creative',
    docId: 'card-game',
    tour: 'teach-cardgame',
  },
  screen_reading: {
    goal: 'screen',
    docId: 'screen-reading',
    tour: 'teach-reading',
  },
  screen_live: {
    goal: 'screen',
    docId: 'screen-live',
    tour: 'teach-live',
  },
  screen_awareness: {
    goal: 'screen',
    docId: 'screen-awareness',
    guideId: 'browser-extension',
  },
  daily_brief: {
    goal: 'screen',
    docId: 'daily-brief',
  },
  personal_agent: {
    goal: 'screen',
    docId: 'dispatch-tasks',
  },
  computer_use: {
    goal: 'screen',
    docId: 'computer-use',
  },
  harness_bridge: {
    goal: 'coding',
    docId: 'other-kernels',
    guideId: 'local-models',
    tour: 'teach-kernel',
  },
  coding_sessions: {
    goal: 'coding',
    docId: 'coding-sessions',
  },
  external_access: {
    goal: 'coding',
    docId: 'external-agents',
  },
  motion_generation: {
    goal: 'creative',
    docId: 'motion-generation',
    guideEntryId: 'motion-generation',
  },
  motion_capture: {
    goal: 'creative',
    docId: 'motion-capture',
  },
};

function setupTierOf(pluginId: PluginId): SetupTier {
  const p = PLUGINS.find((x) => x.id === pluginId);
  if (!p) return 'ready';
  if (p.cost === 'service') return 'self_host';
  if (p.cost === 'local' || p.cost === 'none' || p.cost === 'model_partial' || p.cost === 'local_or_service') return 'ready';
  return 'account';
}

export const SHOWCASE_ITEMS: readonly CodexShowcaseItem[] = PLUGINS.map((p) => ({ id: p.id, tier: setupTierOf(p.id), ...SHOWCASE_META[p.id] }));

/** What a feature's 部署指南 opens; null for none. The voice guide is GPT-SoVITS's, so Breeze opens its own manual page. */
export function guideOf(item: CodexShowcaseItem, voiceProvider: unknown): CodexOpenDetail | null {
  if (item.id === 'voice' && voiceInterface(voiceProvider) === 'breeze') return { entryId: 'breeze-voice' };
  if (item.guideEntryId) return { entryId: item.guideEntryId };
  return item.guideId ? { guideId: item.guideId } : null;
}
