// The page tours. A step points at the element carrying `data-guide="<target>"`, or `set-<row id>` at a settings row; `{key:<setting id>}` in its text shows the
// user's current key for that setting. tests/e2e/guide.spec.ts opens every step of every tour, so a renamed or removed anchor fails it.
// tests/e2e/guide.spec.ts loads this file in Node, where ../i18n (import.meta.glob) cannot load: read i18next directly.
import i18next from 'i18next';
import type { NavTarget, PageId } from '../shell/nav';

/** `tip`: a card beside the target, its arrow toward it; `her`: the character's own box at the window's lower left. */
export type GuideSpeaker = 'tip' | 'her';

export interface GuideStep {
  /** `data-guide` of the element to frame; none shows only the character's box. */
  target?: string;
  text: string;
  speaker: GuideSpeaker;
  /** The frame round the target; square unless given. */
  shape?: 'square' | 'circle';
  /** A hand over the target that shows how to use it. */
  gesture?: 'click' | 'drag';
  /** A strong step that also moves on with 下一步: its target is a switch the user may already have on. */
  next?: boolean;
  /** Where the step's target is, when not where the step before left the user. */
  at?: NavTarget;
}

/**
 * `weak`: opens by itself on the page's first visit, dims without taking clicks, at most 3 steps; a step whose target is not on
 * screen is passed over. `strong`: lets only the framed target take clicks, at most 4 steps, `title` names the feature at its start;
 * it opens only from a manual entry's 教我用 and is never marked seen.
 */
export interface GuideTour {
  id: string;
  page: PageId;
  kind: 'weak' | 'strong';
  title?: string;
  /** Where a strong tour opens. */
  start?: NavTarget;
  steps: readonly GuideStep[];
}

/** A tour whose step `n` (from 1) reads `guide:tours.<id>.<n>` in the current language, a strong one's title `guide:tours.<id>.title`. */
function tour(t: Omit<GuideTour, 'steps' | 'title'> & { steps: ReadonlyArray<Omit<GuideStep, 'text'>> }): GuideTour {
  const say = i18next.t as unknown as (key: string) => string;
  const out: GuideTour = { ...t, steps: t.steps.map((s, i) => ({ ...s, get text() { return say(`guide:tours.${t.id}.${i + 1}`); } })) };
  return t.kind === 'strong' ? { ...out, get title() { return say(`guide:tours.${t.id}.title`); } } : out;
}

export const TOURS: readonly GuideTour[] = [
  tour({
    id: 'home',
    page: 'home',
    kind: 'weak',
    steps: [
      { target: 'home-pages', speaker: 'her' },
      { target: 'home-tools', speaker: 'tip' },
      { target: 'home-help', speaker: 'tip', shape: 'circle' },
    ],
  }),
  tour({
    id: 'chat',
    page: 'chat',
    kind: 'weak',
    steps: [
      { target: 'chat-composer', speaker: 'her' },
      { target: 'chat-topics', speaker: 'tip' },
      { target: 'chat-model', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'character',
    page: 'character',
    kind: 'weak',
    steps: [
      { target: 'char-sections', speaker: 'her' },
      { target: 'char-manage', speaker: 'tip', shape: 'circle', gesture: 'click' },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'settings',
    page: 'settings',
    kind: 'weak',
    steps: [
      { target: 'page-tabs', speaker: 'her' },
      { target: 'set-search', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'memory',
    page: 'memory',
    kind: 'weak',
    steps: [
      { target: 'memory-facts', speaker: 'her' },
      { target: 'memory-review', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'features',
    page: 'features',
    kind: 'weak',
    steps: [
      { target: 'features-canvas', speaker: 'her' },
      { target: 'features-detail', speaker: 'tip' },
    ],
  }),
  tour({
    id: 'teach-voice',
    page: 'features',
    kind: 'strong',
    // The voice service picker is among the voice feature's rows, which a link to it shows.
    start: { page: 'features', item: 'voiceProvider' },
    steps: [
      { target: 'set-plugins.voice', speaker: 'tip', next: true },
      { target: 'set-voiceProvider', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-reading',
    page: 'features',
    kind: 'strong',
    start: { page: 'features', item: 'plugins.screen_reading' },
    steps: [
      { target: 'set-plugins.screen_reading', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-import',
    page: 'character',
    kind: 'strong',
    start: { page: 'character' },
    steps: [
      { target: 'char-manage', speaker: 'tip', shape: 'circle', gesture: 'click' },
      { target: 'char-manage-open', speaker: 'tip', gesture: 'click' },
      { target: 'char-import', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-model',
    page: 'features',
    kind: 'strong',
    start: { page: 'features', item: 'plugins.light_ai' },
    // 当前内核 shows only while AI 对话 is on; a link to it opens its folded step.
    steps: [
      { target: 'set-plugins.light_ai', speaker: 'tip', next: true },
      { target: 'set-kcur', speaker: 'tip', next: true, at: { page: 'settings', group: 'kernel', item: 'kcur' } },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-kernel',
    page: 'settings',
    kind: 'strong',
    start: { page: 'settings', group: 'kernel', item: 'kcur' },
    steps: [
      { target: 'set-kcur', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-dance',
    page: 'features',
    kind: 'strong',
    start: { page: 'features', item: 'plugins.dance' },
    steps: [
      { target: 'set-plugins.dance', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-cardgame',
    page: 'features',
    kind: 'strong',
    start: { page: 'features', item: 'plugins.card_game' },
    steps: [
      { target: 'set-plugins.card_game', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
  tour({
    id: 'teach-live',
    page: 'features',
    kind: 'strong',
    start: { page: 'features', item: 'plugins.screen_live' },
    steps: [
      { target: 'set-plugins.screen_live', speaker: 'tip', next: true },
      { speaker: 'her' },
    ],
  }),
];

/** The tour that opens by itself on `page`, if it has one. */
export const pageTour = (page: string | undefined): GuideTour | undefined => TOURS.find((t) => t.page === page && t.kind === 'weak');
