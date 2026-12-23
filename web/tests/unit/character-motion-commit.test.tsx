import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTIONS } from '../../src/mock/character';
import { useMotions } from '../../src/pages/character/useMotions';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('her motions on the page', () => {
  const nod = MOTIONS.find((a) => a.id === 'nod')!;
  const hook = () => renderHook(({ actions }) => useMotions({ character: 'si', actions, toast: () => {} }), { initialProps: { actions: MOTIONS } });

  it('keeps the newer flip when the answer to an older one lands after it', async () => {
    const answers: Array<(r: { switches: Record<string, boolean>; adjusted: [] }) => void> = [];
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => void answers.push(r)));
    const { result } = hook();
    act(() => result.current.apply(nod, false));
    act(() => result.current.apply(nod, true));
    await act(async () => answers[1]!({ switches: { nod: true }, adjusted: [] }));
    await act(async () => answers[0]!({ switches: { nod: false }, adjusted: [] }));
    expect(result.current.value(nod)).toBe(true);
  });

  it('stops a loop when the page under it goes, and leaves a single play to end', async () => {
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    const looping = hook();
    await act(async () => looping.result.current.preview(nod, 1, true));
    looping.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
    const once = hook();
    await act(async () => once.result.current.preview(nod, 1, false));
    once.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops a loop the desktop starts only after the page under it went', async () => {
    let started!: () => void;
    const play = vi.spyOn(bridge.avatar, 'playAction').mockImplementation(() => new Promise<void>((r) => (started = r)));
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    const { result, unmount } = hook();
    let out: Promise<void> = Promise.resolve();
    act(() => void (out = result.current.preview(nod, 1, true)));
    await waitFor(() => expect(play).toHaveBeenCalled());
    unmount();
    await act(async () => {
      started();
      await out;
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
