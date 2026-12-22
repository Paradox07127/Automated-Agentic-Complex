// 动作编排 › 时间轴: the path it sends to the stage preview, play, stop and loop, and what its stage cell says while the preview loads or fails.
import { act, cleanup, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewPlacement, PreviewSequence } from '../../src/bridge';
import type { Toast } from '../../src/shell/feedback';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { click, mount, node, pick, PONDER_LOOP, toView } from './graphPage';

const RECT = { x: 40, y: 120, width: 168, height: 200, top: 120, left: 40, right: 208, bottom: 320, toJSON: () => ({}) } as DOMRect;
const NONE = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;

let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;
let sequence: Mock<(s: PreviewSequence) => Promise<boolean>>;

const tl = () => document.querySelector<HTMLElement>('[data-timeline]')!;
const cell = () => tl().querySelector<HTMLElement>('[data-preview-stage]')!;
const btn = (name: string) => within(tl()).queryByRole('button', { name });
/** The playhead's seconds, as the header reads them. */
const clock = () => parseFloat(within(tl()).getByText(/^\/ /).parentElement!.textContent!);
const total = () => within(tl()).getByText(/^\/ /).textContent;
/** Lets `ms` of time pass, animation frames and the playhead's clock with it. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open(toast?: Toast) {
  await mount(toast);
  await toView('思考');
  await pick(node(PONDER_LOOP));
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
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
      .filter((e) => e.id !== 'edge:ponder_end>idle_a')
      .map((e) => (e.id === 'edge:ponder_end>relax_in_a' ? { ...e, blend_s: 0.5 } : e.id === 'edge:relax_in_a>relax_a' ? { ...e, blend_s: 0.6 } : e));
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

  it('plays a second pass from 0 once a pass with loop off has ended', async () => {
    await open();
    await click(btn('循环播放')!);
    await click(btn('播放')!);
    await pass(12_000);
    expect(btn('播放')).not.toBeNull();
    await click(btn('播放')!);
    await pass(1_000);
    expect(sequence).toHaveBeenCalledTimes(2);
    expect(btn('停下')).not.toBeNull();
    expect(clock()).toBeCloseTo(1, 0);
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

  it('keeps play off while the stop loads her idle again, then plays the chain without an error', async () => {
    // As the shell: a show with a new request loads her anew, and a sequence needs a drawn load.
    let loading = false;
    let drawn: () => void = () => {};
    show.mockImplementation((at) => {
      if (!at.request) return Promise.resolve(true);
      loading = true;
      return new Promise<boolean>((resolve) => (drawn = () => ((loading = false), resolve(true))));
    });
    sequence.mockImplementation(async () => {
      if (loading) throw { code: 'preview_disconnected' };
      return true;
    });
    const toast = vi.fn<Toast>();
    await open(toast);
    await click(btn('播放')!);
    await pass(1_000);
    await click(btn('停下')!);
    await pass(32);
    expect((btn('播放') as HTMLButtonElement).disabled).toBe(true);
    await click(btn('播放')!);
    await act(async () => drawn());
    await click(btn('播放')!);
    await pass(32);
    expect(toast).not.toHaveBeenCalled();
    expect(sequence).toHaveBeenCalledTimes(2);
    expect(btn('停下')).not.toBeNull();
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

  it('moves the playhead on each frame, and draws the page again only as the tenths of its clock change', async () => {
    let commits = 0;
    await mount(undefined, { onRender: () => void (commits += 1) });
    await toView('思考');
    await pick(node(PONDER_LOOP));
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    await click(btn('播放')!);
    const head = tl().querySelector<HTMLElement>('i[class^="_ph"]')!;
    const at = () => parseFloat(head.style.getPropertyValue('--f'));
    commits = 0;
    // One frame per act, as the app has: one act for many frames would draw them all at once.
    for (let i = 0; i < 62; i += 1) await pass(16);
    // 62 frames in a second, 10 tenths.
    expect(commits).toBeLessThanOrEqual(12);
    expect(clock()).toBeCloseTo(1, 0);
    const one = at();
    await pass(16);
    expect(at()).toBeGreaterThan(one);
    for (let i = 0; i < 61; i += 1) await pass(16);
    expect(at() / one).toBeCloseTo(2, 1);
    await click(btn('停下')!);
    expect(at() / one).toBeCloseTo(2, 1);
  });

  it('shows the load in the stage cell, and why the preview failed with a way to try again', async () => {
    let fail: (e: unknown) => void = () => {};
    show.mockImplementation(() => new Promise<boolean>((_, reject) => (fail = reject)));
    await mount();
    expect(within(cell()).getByRole('progressbar')).toBeTruthy();
    await act(async () => fail({ code: 'preview_disconnected' }));
    expect(within(cell()).queryByRole('progressbar')).toBeNull();
    expect(within(cell()).getByRole('status').textContent).toContain('实时预览服务断开了');
    const calls = show.mock.calls.length;
    await click(within(cell()).getByRole('button', { name: '重试预览' }));
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(calls));
  });
});
