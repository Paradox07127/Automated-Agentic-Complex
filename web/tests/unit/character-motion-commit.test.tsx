// 动作 → 动作开关: useMotions' save of the switch drafts, and the action bar's 撤销 / 保存 while the host switches characters.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { MOTIONS } from '../../src/mock/character';
import { useMotions } from '../../src/pages/character/useMotions';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('the action-switch save', () => {
  const nod = MOTIONS.find((a) => a.id === 'nod')!;
  const stretch = MOTIONS.find((a) => a.id === 'stretch')!;
  const hook = () =>
    renderHook((p: { actions: typeof MOTIONS }) => useMotions({ character: 'si', actions: p.actions, toast }), { initialProps: { actions: MOTIONS } });

  it('keeps a switch changed while an earlier save is in flight, and sends the character it shows', async () => {
    let answer!: (r: { switches: Record<string, boolean>; adjusted: [] }) => void;
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => (answer = r)));
    const { result } = hook();
    act(() => result.current.toggle(nod, false));
    act(() => result.current.save());
    act(() => result.current.toggle(stretch, false));
    expect(set).toHaveBeenCalledWith('si', { nod: false });
    await act(async () => answer({ switches: { nod: false }, adjusted: [] }));
    expect(result.current.changed).toEqual({ stretch: false });
    expect(result.current.value(nod)).toBe(false);
  });

  it('does not send a draft switch of an action that is gone', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: {}, adjusted: [] });
    const { result, rerender } = hook();
    act(() => result.current.toggle(nod, false));
    act(() => result.current.toggle(stretch, false));
    rerender({ actions: MOTIONS.filter((a) => a.id !== 'nod') });
    expect(result.current.changed).toEqual({ stretch: false });
    await act(async () => result.current.save());
    expect(set).toHaveBeenCalledWith('si', { stretch: false });
  });

  it('stops a looping preview on the desktop when the page under it goes, and leaves a single play to end', async () => {
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    const looping = hook();
    await act(async () => looping.result.current.preview(nod, 1, true));
    looping.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
    const once = hook();
    await act(async () => once.result.current.preview(nod, 1));
    once.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
