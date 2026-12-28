import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MoodRoot } from '../../src/surfaces/desktop/MoodRoot';
import type { DesktopAnchor } from '../../src/bridge/protocol';
import { desktopHarness, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';

// The bubble on her head shows the face a `mood` feed event names and puts it away by itself.

stubMatchMedia();
/** The animations played, oldest first; each ends when the test says so. */
let played: { iterations: number; end: () => Promise<void> }[] = [];
beforeEach(() => {
  played = [];
  Element.prototype.animate = function (_frames: unknown, options: KeyframeAnimationOptions) {
    let done = () => {};
    const timing = { iterations: options.iterations ?? 1, currentIteration: 0 };
    const row = { get iterations() { return timing.iterations; }, end: () => act(async () => done()) };
    played.push(row);
    return {
      finished: new Promise<void>((resolve) => (done = resolve)), cancel() {},
      effect: { getComputedTiming: () => timing, updateTiming: (t: { iterations: number }) => Object.assign(timing, t) },
    } as unknown as Animation;
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).animate;
  delete window.agenticComplex;
  window.location.hash = '';
});

function mount() {
  const h = desktopHarness('#/mood');
  render(<MoodRoot />);
  return { ...h, mood: (face: string | null, extra = {}) => h.push.event('mood', { face, held: false, at: Date.now() / 1000, ...extra }) };
}
const anchorAt = (docked: DesktopAnchor['docked']): DesktopAnchor =>
  ({ panel: 'mood', state: 'settled', side: 'above', docked, far: false, toHead: null, room: { width: 100, height: 80 } });
const face = () => document.querySelector<HTMLElement>('[data-face]')?.dataset.face ?? null;

it('shows a face until its time is over, and none that the feed only replays', async () => {
  const m = mount();
  await m.mood('happy', { at: Date.now() / 1000 - 60 });
  expect(face()).toBeNull();
  await m.mood('happy');
  expect(face()).toBe('happy');
  for (let i = 0; i < 3; i += 1) await played[i]?.end();
  expect(face()).toBeNull();
});

it('keeps a held face until it is let go', async () => {
  const m = mount();
  await m.mood('think', { held: true });
  const hold = played.find((a) => a.iterations === Infinity)!;
  expect(hold).toBeDefined();
  await m.mood(null);
  expect(face()).toBe('think');
  expect(hold.iterations).toBe(1);
});

it('puts the face away once she is docked or dances and takes none until she is back', async () => {
  const m = mount();
  await m.mood('happy');
  await m.push.state(state({ performing: true }));
  expect(face()).toBeNull();
  await m.mood('sad');
  await m.push.state(state());
  expect(face()).toBeNull();
  await m.mood('happy');
  await m.push.anchor(anchorAt('noroom'));
  expect(face()).toBeNull();
  await m.mood('sad');
  expect(face()).toBeNull();
  await m.push.anchor(anchorAt(null));
  await m.mood('sad');
  expect(face()).toBe('sad');
});
