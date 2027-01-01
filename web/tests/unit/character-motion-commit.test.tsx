import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTIONS } from '../../src/mock/character';
import type { Toast } from '../../src/shell/feedback';
import { useMotions } from '../../src/pages/character/useMotions';
import { WithQuery } from './withQuery';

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
  const hook = (toast: Toast = () => {}) =>
    renderHook(({ character, actions }) => useMotions({ character, actions, toast }),
      { initialProps: { character: 'si', actions: MOTIONS }, wrapper: WithQuery });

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

  it('takes nothing from a whole table older than the last one', async () => {
    const wave = MOTIONS.find((a) => a.id !== 'nod')!;
    const answers: Array<(r: { switches: Record<string, boolean>; adjusted: [] }) => void> = [];
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => void answers.push(r)));
    const { result } = hook();
    act(() => result.current.apply(nod, false));
    act(() => result.current.apply(wave, false));
    await act(async () => answers[1]!({ switches: { nod: false, [wave.id]: false }, adjusted: [] }));
    await act(async () => answers[0]!({ switches: { nod: false, [wave.id]: true }, adjusted: [] }));
    expect([result.current.value(nod), result.current.value(wave)]).toEqual([false, false]);
  });

  it('says nothing of a flip on the character left, whether it was taken or not', async () => {
    const answers: Array<{ taken: (r: unknown) => void; failed: (e: Error) => void }> = [];
    vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((taken, failed) => void answers.push({ taken: taken as never, failed })));
    const toast = vi.fn();
    const { result, rerender } = hook(toast);
    act(() => result.current.apply(nod, !nod.enabled));
    act(() => result.current.apply(nod, !nod.enabled));
    rerender({ character: 'wei', actions: MOTIONS });
    await act(async () => answers[0]!.taken({ switches: { nod: !nod.enabled }, adjusted: [{ id: 'nod', reason: 'required' }] }));
    await act(async () => answers[1]!.failed(new Error('offline')));
    expect(result.current.value(nod)).toBe(nod.enabled);
    expect(result.current.refused).toBeNull();
    expect(toast).not.toHaveBeenCalled();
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
