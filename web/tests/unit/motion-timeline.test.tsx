// 动作编排 › 时间轴: the path it sends to the stage preview, play, stop and loop.
import { act, cleanup, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewPlacement, PreviewSequence } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { click, mount, node, pick, PONDER_LOOP, toView } from './graphPage';

const RECT = { x: 40, y: 120, width: 168, height: 200, top: 120, left: 40, right: 208, bottom: 320, toJSON: () => ({}) } as DOMRect;
const NONE = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;

let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;
let sequence: Mock<(s: PreviewSequence) => Promise<boolean>>;

const tl = () => document.querySelector<HTMLElement>('[data-timeline]')!;
const btn = (name: string) => within(tl()).queryByRole('button', { name });
/** The playhead's seconds, as the header reads them. */
const clock = () => parseFloat(within(tl()).getByText(/^\/ /).parentElement!.textContent!);
const total = () => within(tl()).getByText(/^\/ /).textContent;
/** Lets `ms` of time pass, animation frames and the playhead's clock with it. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open() {
  const view = await mount();
  await toView('思考');
  await pick(node(PONDER_LOOP));
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  return view;
}

beforeEach(() => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  show = vi.fn(async (_at: PreviewPlacement) => true);
  sequence = vi.fn(async (_s: PreviewSequence) => true);
  window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, sequence } } };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-preview-stage') ? RECT : NONE;
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作编排 › 时间轴', () => {
  it('sends the way back through the bridge clip with the blend of each joint, and counts it in the run', async () => {
    const edges = MOTION_GRAPH.edges;
    // ponder_end rests on relax_a by way of the bridge relax_in_a.
    MOTION_GRAPH.edges = edges
      .filter((e) => `${e.from}>${e.to}` !== 'ponder_end>idle_a')
      .map((e) => (`${e.from}>${e.to}` === 'ponder_end>relax_in_a' ? { ...e, blend_s: 0.5 } : `${e.from}>${e.to}` === 'relax_in_a>relax_a' ? { ...e, blend_s: 0.6 } : e));
    try {
      await open();
      await click(btn('播放')!);
      expect(sequence).toHaveBeenCalledWith({ clips: ['idle_a', 'ponder_start', 'ponder_loop', 'ponder_end', 'relax_in_a', 'relax_a'], blend_s: [0.4, 0.25, 0.25, 0.5, 0.6] });
      // idle_a 4 s, the chain 4.6 s, relax_in_a 0.8 s and the 0.6 s blend into relax_a.
      expect(total()).toBe(' / 10 秒');
    } finally {
      MOTION_GRAPH.edges = edges;
    }
  });

  it('stops the stage with the playhead, and starts the playhead from 0 with the next play', async () => {
    await open();
    const shown = show.mock.calls.length;
    await click(btn('播放')!);
    await pass(2_000);
    await click(btn('停下')!);
    await pass(32);
    // A new show puts her back in her idle: the shell has no pause for a sequence.
    expect(show.mock.calls.length).toBeGreaterThan(shown);
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ request: 1 }));
    await click(btn('播放')!);
    await pass(500);
    expect(clock()).toBeCloseTo(0.5, 0);
  });

  it('sends the path again for each pass while looping, and stops at the end once loop is turned off midway', async () => {
    await open();
    await click(btn('播放')!);
    await pass(10_000);
    expect(sequence).toHaveBeenCalledTimes(2);
    expect(btn('停下')).not.toBeNull();
    await click(btn('循环播放')!);
    await pass(10_000);
    expect(btn('播放')).not.toBeNull();
    expect(sequence).toHaveBeenCalledTimes(2);
  });

  it('moves the playhead only once the stage draws the path, on each pass', async () => {
    let drawn!: (ok: boolean) => void;
    sequence.mockImplementation(() => new Promise((r) => (drawn = r)));
    await open();
    await click(btn('播放')!);
    await pass(1_000);
    expect(clock()).toBe(0);
    await act(async () => drawn(true));
    await pass(500);
    expect(clock()).toBeCloseTo(0.5, 0);
    await pass(9_500);
    expect(sequence).toHaveBeenCalledTimes(2);
    const end = clock();
    await pass(1_000);
    expect(clock()).toBe(end);
    await act(async () => drawn(true));
    await pass(500);
    expect(clock()).toBeCloseTo(0.5, 0);
  });

  it('ends with the stage where the stage cuts a long hold short', async () => {
    const { chains } = MOTION_GRAPH;
    MOTION_GRAPH.chains = { ...chains, ponder_start: chains.ponder_start.map((s) => (s.hold_range_s ? { ...s, hold_range_s: [300, 300] } : s)) };
    try {
      await open();
      await click(btn('播放')!);
      await click(btn('循环播放')!);
      await pass(70_000);
      expect(btn('播放')).not.toBeNull();
      expect(total()).toBe(` / ${clock()} 秒`);
      expect(clock()).toBeGreaterThan(300);
    } finally {
      MOTION_GRAPH.chains = chains;
    }
  });

  it('ends the run once she cannot be shown', async () => {
    const view = await open();
    await click(btn('播放')!);
    await pass(500);
    await view.now({ switching: true });
    expect(btn('停下')).toBeNull();
    await view.now({});
    await pass(20_000);
    expect(sequence).toHaveBeenCalledTimes(1);
  });
});
