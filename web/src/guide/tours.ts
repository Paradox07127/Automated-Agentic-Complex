// The page tours. A step points at the element carrying `data-guide="<target>"`, or `set-<row id>` at a settings row; `{key:<setting id>}` in its text shows the
// user's current key for that setting. tests/e2e/guide.spec.ts opens every step of every tour, so a renamed or removed anchor fails it.
// That spec loads this file in Node, where ../i18n (import.meta.glob) cannot load: read i18next directly.
import i18next from 'i18next';
import type { NavTarget, PageId } from '../shell/nav';

/** `tip`: a card beside the target, its arrow toward it; `her`: the character's own box at the window's lower left. */
type GuideSpeaker = 'tip' | 'her';

export interface GuideStep {
  /** `data-guide` of the element to frame; none shows only the character's box. */
  target?: string;
  text: string;
  speaker: GuideSpeaker;
  /** The frame round the target; square unless given. */
  shape?: 'square' | 'circle';
  /** A hand over the target that shows how to use it. */
  gesture?: 'click';
  /** Where the step's target is, when the step before may not have led there. */
  at?: NavTarget;
}

/** Every step goes on with 下一步 or a click on its target (a switch, which carries `data-on`: only once it is saved on); one whose target is not on screen is passed over. */
export interface GuideTour {
  id: string;
  page: PageId;
  /** Where a tour started from the manual, the feature page or a chat card (带我用) opens; it is never marked seen. Without it the tour opens by itself on the page's first visit. */
  start?: NavTarget;
  steps: readonly GuideStep[];
}

/** A tour whose step `n` (from 1) reads `guide:tours.<id>.<n>` in the current language. */
function tour(t: Omit<GuideTour, 'steps'> & { steps: ReadonlyArray<Omit<GuideStep, 'text'>> }): GuideTour {
  const say = i18next.t as unknown as (key: string) => string;
  return { ...t, steps: t.steps.map((s, i) => ({ ...s, get text() { return say(`guide:tours.${t.id}.${i + 1}`); } })) };
}

export const TOURS: readonly GuideTour[] = [
  tour({
    id: 'home',
    page: 'home',
    steps: [
      { target: 'home-pages', speaker: 'her' },
      { target: 'home-tools', speaker: 'tip' },
      { target: 'home-notice', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'chat',
    page: 'chat',
    steps: [
      { target: 'chat-composer', speaker: 'her' },
      { target: 'chat-topics', speaker: 'tip' },
      { target: 'chat-model', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'character',
    page: 'character',
    steps: [
      { target: 'char-sections', speaker: 'her' },
      { target: 'char-manage', speaker: 'tip', shape: 'circle', gesture: 'click' },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'settings',
    page: 'settings',
    steps: [
      { target: 'page-tabs', speaker: 'her' },
      { target: 'set-search', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'memory',
    page: 'memory',
    steps: [
      { target: 'memory-facts', speaker: 'her' },
      { target: 'memory-review', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'features',
    page: 'features',
    steps: [
      { target: 'features-canvas', speaker: 'her' },
      { target: 'features-detail', speaker: 'tip', at: { page: 'features', item: 'plugins.light_ai' } },
    ],
  }),
  tour({
    id: 'teach-voice',
    page: 'features',
    // The voice service picker is among the voice feature's rows, which a link to it shows.
    start: { page: 'features', item: 'voiceProvider' },
    steps: [
      { target: 'set-plugins.voice', speaker: 'tip' },
      { target: 'set-voiceProvider', speaker: 'tip', at: { page: 'features', item: 'voiceProvider' } },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-import',
    page: 'character',
    start: { page: 'character' },
    steps: [
      { target: 'char-manage', speaker: 'tip', shape: 'circle', gesture: 'click' },
      { target: 'char-manage-open', speaker: 'tip', gesture: 'click' },
      { target: 'char-import', speaker: 'tip', at: { page: 'character', pane: 'manage' } },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-model',
    page: 'features',
    start: { page: 'features', item: 'plugins.light_ai' },
    // 当前内核 shows only while AI 对话 is on; a link to it opens its folded step.
    steps: [
      { target: 'set-plugins.light_ai', speaker: 'tip' },
      { target: 'set-kcur', speaker: 'tip', at: { page: 'settings', group: 'kernel', item: 'kcur' } },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-kernel',
    page: 'settings',
    start: { page: 'settings', group: 'kernel', item: 'kcur' },
    steps: [
      { target: 'set-kcur', speaker: 'tip' },
      { speaker: 'her' },
    ],
  }),
];

/** The tour that opens by itself on `page`, if it has one. */
export const pageTour = (page: string | undefined): GuideTour | undefined => TOURS.find((t) => t.page === page && !t.start);
