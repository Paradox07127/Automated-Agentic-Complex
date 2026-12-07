// The page tours. A step points at the element carrying `data-guide="<target>"`; `{key:<setting id>}` in its text shows the
// user's current key for that setting. tests/e2e/guide.spec.ts opens every step of every tour, so a renamed or removed anchor fails it.
import i18next from 'i18next';
import type { PageId } from '../shell/nav';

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
}

/**
 * `weak`: opens by itself on the page's first visit, dims without taking clicks, at most 3 steps; a step whose target is not on
 * screen is passed over. `strong`: lets only the framed target take clicks, at most 4 steps, `title` names the feature at its start.
 */
export interface GuideTour {
  id: string;
  page: PageId;
  kind: 'weak' | 'strong';
  title?: string;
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
      { target: 'set-perm', speaker: 'tip', gesture: 'click' },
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
];

/** The tour that opens by itself on `page`, if it has one. */
export const pageTour = (page: string | undefined): GuideTour | undefined => TOURS.find((t) => t.page === page && t.kind === 'weak');
