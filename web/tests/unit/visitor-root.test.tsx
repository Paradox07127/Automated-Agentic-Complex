import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { VisitorState } from '../../../protocol/ui-bridge/desktop.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import { VisitorRoot } from '../../src/surfaces/desktop/VisitorRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-reduce-motion');
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).animate;
});

/** Each animation with its keyframes; `end` finishes it, a cancelled one never finishes. */
async function mount() {
  const played: { frames: Keyframe[]; end(): void }[] = [];
  Element.prototype.animate = ((frames: Keyframe[]) => {
    let cancel = () => {};
    const finished = new Promise<void>((end, reject) => {
      cancel = () => reject(new Error('cancelled'));
      played.push({ frames, end });
    });
    finished.catch(() => {}); // The browser marks a cancelled one handled.
    return { finished, cancel };
  }) as never;
  const bridge = window.agenticComplex = createFakeBridge({ surface: 'stack', still: true });
  let show = (_: VisitorState) => {};
  vi.spyOn(bridge.visitor, 'onState').mockImplementation((cb) => ((show = cb), () => {}));
  const gone = vi.spyOn(bridge.visitor, 'gone');
  render(<VisitorRoot />);
  return { played, gone, come: (s: VisitorState) => act(async () => show(s)) };
}
const dragon = () => document.querySelector('button')!;

it('looks into the screen from either side under reduced motion too', async () => {
  document.documentElement.setAttribute('data-reduce-motion', '');
  const { played, come } = await mount();
  await come({ who: 1, side: 'left' });
  expect(played[0]!.frames.map((f) => f.transform)).toEqual(['scaleX(-1)', 'scaleX(-1)']);
  await come({ who: 1, side: 'right' });
  expect(played[1]!.frames.map((f) => f.transform)).toEqual(['scaleX(1)', 'scaleX(1)']);
});

it('one that hops off as the next comes does not send that one away', async () => {
  const { played, gone, come } = await mount();
  await come({ who: 1, side: 'left' });
  await act(async () => dragon().click());
  const going = played.at(-1)!;
  await come({ who: 2, side: 'left' });
  await act(async () => going.end());
  expect(gone).not.toHaveBeenCalled();
  await act(async () => dragon().click());
  await act(async () => played.at(-1)!.end());
  expect(gone).toHaveBeenCalledTimes(1);
});
