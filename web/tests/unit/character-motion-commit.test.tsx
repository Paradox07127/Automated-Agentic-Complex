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

describe('the action-switch save', () => {
  const nod = MOTIONS.find((a) => a.id === 'nod')!;
  const stretch = MOTIONS.find((a) => a.id === 'stretch')!;
  const hook = () => renderHook(({ actions }) => useMotions({ character: 'si', actions, toast: () => {} }), { initialProps: { actions: MOTIONS } });

  it('does not send a draft switch of an action that is gone', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: {}, adjusted: [] });
    const { result, rerender } = hook();
    act(() => result.current.toggle(nod, false));
    act(() => result.current.toggle(stretch, false));
    rerender({ actions: MOTIONS.filter((a) => a.id !== 'nod') });
    await act(async () => result.current.save());
    expect(set).toHaveBeenCalledWith('si', { stretch: false });
  });

  it('keeps the switches changed or flipped back while an earlier save is in flight', async () => {
    let answer!: (r: { switches: Record<string, boolean>; adjusted: [] }) => void;
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => (answer = r)));
    const { result } = hook();
    act(() => result.current.toggle(nod, false));
    act(() => result.current.save());
    act(() => result.current.toggle(nod, true));
    act(() => result.current.toggle(stretch, false));
    await act(async () => answer({ switches: { nod: false }, adjusted: [] }));
    expect(result.current.changed).toEqual({ nod: true, stretch: false });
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
