import { act, cleanup, render } from '@testing-library/react';
import { useRef, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { useRegions } from '../../src/surfaces/desktop/hooks/useRegions';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function Panel({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  return <div ref={ref}>{children}</div>;
}

function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return vi.spyOn(bridge.window, 'setInteractiveRegions');
}

// A desktop panel is ordered out until it reports a region, and a hidden window runs no animation frames.
it('reports a new region while animation frames are paused, so a hidden panel can show', async () => {
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
  const sent = mount();
  const { rerender } = render(<Panel />);
  rerender(<Panel><button data-region="">指令环</button></Panel>);
  await act(async () => {});
  expect(sent.mock.calls.at(-1)?.[0]).toHaveLength(1);
});

// An entry animation moves a card with a transform, which neither ResizeObserver nor MutationObserver sees.
it('takes clicks and draws glass where the card stands once its animation ends', async () => {
  const sent = mount();
  const { container } = render(<Panel><div data-glass="" data-region="" /></Panel>);
  const card = container.querySelector<HTMLElement>('[data-glass]')!;
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 40, 200, 80));
  card.dispatchEvent(new Event('animationend', { bubbles: true }));
  await vi.waitFor(() => expect(sent.mock.calls.at(-1)).toEqual([[{ x: 10, y: 40, width: 200, height: 80 }], [{ x: 10, y: 40, w: 200, h: 80 }]]));
});

it('names the mark whose text a glass rect is', async () => {
  const sent = mount();
  const { container } = render(<Panel><span data-glass="n1" /></Panel>);
  const text = container.querySelector<HTMLElement>('[data-glass]')!;
  vi.spyOn(text, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 40, 200, 80));
  text.dispatchEvent(new Event('animationend', { bubbles: true }));
  await vi.waitFor(() => expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ id: 'n1', x: 10, y: 40, w: 200, h: 80 }]));
});

// The panels' CSS moves a card to her other side by an attribute alone.
it.each(['data-side', 'data-tip', 'data-mirror', 'data-tail'])('takes clicks where the card stands after %s moved it', async (attr) => {
  const sent = mount();
  const { container } = render(<Panel><div data-region="" /></Panel>);
  const card = container.querySelector<HTMLElement>('[data-region]')!;
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 40, 200, 80));
  card.setAttribute(attr, 'left');
  await act(async () => {});
  expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 300, y: 40, width: 200, height: 80 }]);
});

it('takes clicks on what a hover shows under reduced motion, which no transition announces', async () => {
  document.body.toggleAttribute('data-reduce-motion', true);
  const sent = mount();
  const { container } = render(<Panel><div data-region="" /></Panel>);
  const card = container.querySelector<HTMLElement>('[data-region]')!;
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 40, 200, 80));
  card.dispatchEvent(new Event('pointerover', { bubbles: true }));
  await vi.waitFor(() => expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 10, y: 40, width: 200, height: 80 }]));
  document.body.toggleAttribute('data-reduce-motion', false);
});

// The blur is native's: a box ahead of the growing, fading card, or left behind it, shows as a bare rectangle.
it('has the desktop blurred where the glass shows at each frame of an animation, and nowhere once it is gone', async () => {
  mount();
  const blur = vi.spyOn(window.agenticComplex!.window, 'setBlur');
  const { container, rerender } = render(<Panel><section style={{ clipPath: 'inset(20px 0px 40px 30px round 16px)', opacity: 0.5 }}><i data-blur="" /></section></Panel>);
  const card = container.querySelector<HTMLElement>('section')!, glass = container.querySelector<HTMLElement>('[data-blur]')!;
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
  vi.spyOn(glass, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 50, 384, 240));
  const running = { playState: 'running', effect: { target: card }, finished: new Promise(() => {}) };
  container.firstElementChild!.getAnimations = () => (running.playState === 'running' ? [running as unknown as Animation] : []);
  card.className = 'grows';
  await act(async () => {});
  const box = { x: 8, y: 50, width: 384, height: 240 };
  expect(blur).toHaveBeenLastCalledWith({ ...box, alpha: 0.5, clip: { x: 30, y: 20, width: 370, height: 240, radius: 16 } });
  running.playState = 'finished';
  card.removeAttribute('style');
  await vi.waitFor(() => expect(blur).toHaveBeenLastCalledWith({ ...box, alpha: 1, clip: { ...box, radius: 0 } }));
  rerender(<Panel />);
  await act(async () => {});
  expect(blur).toHaveBeenLastCalledWith(null);
});

// A card on its way out starts its clip by a timer, which changes nothing in the document.
it('has the blur follow a leaving card whose clip starts later', async () => {
  mount();
  const blur = vi.spyOn(window.agenticComplex!.window, 'setBlur');
  const { container, rerender } = render(<Panel><div><section><i data-blur="" /></section></div></Panel>);
  const card = container.querySelector<HTMLElement>('section')!;
  rerender(<Panel><div className="leaving" inert aria-hidden><section><i data-blur="" /></section></div></Panel>);
  await act(async () => {});
  await new Promise((r) => setTimeout(r, 50));
  // The clip's first frame: its opacity comes without a mutation.
  const real = window.getComputedStyle;
  vi.spyOn(window, 'getComputedStyle').mockImplementation((e, p) => {
    const style = real(e, p);
    return e === card ? new Proxy(style, { get: (s, k) => (k === 'opacity' ? '0.5' : Reflect.get(s, k)) }) : style;
  });
  await vi.waitFor(() => expect(blur.mock.calls.at(-1)?.[0]?.alpha).toBe(0.5));
});
