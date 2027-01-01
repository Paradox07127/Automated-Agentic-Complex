import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, PreviewView } from '../../src/bridge/protocol';
import { useInspect } from '../../src/pages/character/useInspect';

type Box = { left: number; top: number; width: number; height: number };
const rect = ({ left, top, width, height }: Box) =>
  ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

/** The stage 600 × 400 at (100, 0) in a 1000 × 800 layer at the origin. */
let stageBox: Box;
const LAYER: Box = { left: 0, top: 0, width: 1000, height: 800 };
const DEFAULT = { turn: 0, tilt: 0, zoom: 1, pan: [0, 0] };

function Probe({ character = 'si' }: { character?: string }) {
  const [grip, setGrip] = useState<HTMLDivElement | null>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const v = useInspect(grip, stage, character);
  return (
    <>
      <div data-preview-layer="" data-testid="layer" />
      <div ref={setGrip} data-testid="grip" />
      <div ref={setStage} data-testid="stage" data-moved={v.moved || undefined} />
    </>
  );
}

let bridge: AgenticComplexBridge;
let view: MockInstance<AgenticComplexBridge['avatar']['preview']['view']>;
let frames: Map<number, FrameRequestCallback>;
let capture: ReturnType<typeof vi.fn>;

/** Runs the frames asked for so far. */
const flush = () =>
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    for (const cb of due) cb(performance.now());
  });
const sent = () => view.mock.calls.map(([v]) => v);
const last = () => sent().at(-1)!;
const camera = (v: PreviewView | undefined) => v && { turn: v.turn, tilt: v.tilt, zoom: v.zoom, pan: v.pan };
const grip = () => screen.getByTestId('grip');
const drag = (el: HTMLElement, from: [number, number], to: [number, number][], init: { button?: number; shiftKey?: boolean } = {}) => {
  fireEvent.pointerDown(el, { pointerId: 1, button: init.button ?? 0, shiftKey: init.shiftKey ?? false, clientX: from[0], clientY: from[1] });
  for (const [x, y] of to) fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: y });
};

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  view = vi.spyOn(bridge.avatar.preview, 'view');
  frames = new Map();
  let id = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => (frames.set(++id, cb), id));
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((n) => void frames.delete(n));
  vi.stubGlobal('devicePixelRatio', 2);
  stageBox = { left: 100, top: 0, width: 600, height: 400 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'stage' || this.hasAttribute('data-preview-stage')) return rect(stageBox);
    if (this.hasAttribute('data-preview-layer')) return rect(LAYER);
    return rect({ left: 0, top: 0, width: 0, height: 0 });
  });
  // jsdom has no pointer capture.
  capture = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { value: capture, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { setPointerCapture?: unknown }).setPointerCapture;
  delete window.agenticComplex;
});

describe('useInspect', () => {
  it('zooms at the pointer: a wheel at the stage\'s right edge keeps that point where it is', () => {
    render(<Probe />);
    const el = grip();
    expect(fireEvent.wheel(el, { deltaY: -100, deltaMode: 0, clientX: 700, clientY: 200 })).toBe(false);
    flush();
    expect(last().pan![0] + 0.5 * last().zoom).toBeCloseTo(0.5);
  });

  it('sends the share of her side view the room\'s camera shows, frame by frame while that camera moves', () => {
    const room = document.body.appendChild(document.createElement('div'));
    room.dataset.trainingRoom = '';
    render(<Probe />);
    expect(last().silhouette).toBe(1);
    const transition = (type: string) => fireEvent(room, Object.assign(new Event(type), { propertyName: '--room-close-now' }));
    transition('transitionrun');
    room.style.setProperty('--room-close-now', '0.25');
    flush();
    expect(last().silhouette).toBe(0.75);
    room.style.setProperty('--room-close-now', '1');
    flush();
    expect(last().silhouette).toBe(0);
    transition('transitionend');
    room.remove();
  });

  it('a new character starts her at the default view; the frame asked for before does not send the old one; unmount resets', () => {
    const { rerender, unmount } = render(<Probe />);
    const el = grip();
    drag(el, [0, 0], [[100, 10]]);
    fireEvent.wheel(el, { deltaY: -300, clientX: 700, clientY: 0 });
    flush();
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 105, clientY: 10 });
    view.mockClear();
    rerender(<Probe character="voice_a" />);
    expect(sent()).toEqual([{ ...DEFAULT, frame: [0.1, 0, 0.6, 0.5] }]);
    flush();
    expect(sent()).toHaveLength(1);
    expect(screen.getByTestId('stage').dataset.moved).toBeUndefined();
    // The drag goes on from where the pointer is.
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 115, clientY: 10 });
    flush();
    expect(camera(last())).toEqual({ turn: 10, tilt: 0, zoom: 1, pan: [0, 0] });
    view.mockClear();
    unmount();
    expect(sent().map(camera)).toEqual([DEFAULT]);
  });
});
