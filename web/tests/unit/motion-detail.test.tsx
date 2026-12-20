import { act, cleanup, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { click, inspector, mount, node, pick, PONDER, PONDER_END, PONDER_LOOP, save, THINK, toView, TO_RELAX } from './graphPage';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;

/** Makes the ponder clips imported for one test: only a clip of the user's own takes a blend; a game clip keeps the game's. */
const ownPonder = () => {
  const clips = MOTION_GRAPH.clips.filter((c) => c.name.startsWith('ponder_')) as Array<{ origin: string }>;
  clips.forEach((c) => (c.origin = 'imported'));
  return () => clips.forEach((c) => (c.origin = 'game'));
};
const slider = () => within(inspector()).getByRole('slider', { name: '进入混合' }) as HTMLInputElement;
const blendTo = (v: string) => act(async () => void fireEvent.change(slider(), { target: { value: v } }));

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

describe('动作编排 › 选中片段', () => {
  it('sets the blend into a clip and gives it back to the pack', async () => {
    onTestFinished(ownPonder());
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await toView('思考');
    await pick(node(PONDER_LOOP));
    expect(slider().value).toBe('0.25');
    await blendTo('0.5');
    await pick(node(PONDER_END));
    await blendTo('0.55');
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: {}, pools: {}, blend_in: { [PONDER_LOOP]: 0.5, [PONDER_END]: 0.55 } });
    await pick(node(PONDER_LOOP));
    await click(within(inspector()).getByRole('button', { name: '恢复默认' }));
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: {}, pools: {}, blend_in: { [PONDER_END]: 0.55 } });
  });

  it('preserves old notes when disabling a chain and keeps base chains on', async () => {
    const notes = { [THINK]: '旧备注' };
    await bridge.avatar.motionOverrides.set('si', { chains: {}, pools: {}, blend_in: {}, notes });
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await toView('思考');
    await pick(node(PONDER));
    expect(within(inspector()).queryByRole('textbox', { name: '备注' })).toBeNull();
    const sw = within(inspector()).getByRole('switch', { name: /^所有动作池触发/ });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await click(sw);
    expect(node(PONDER).dataset.state).toBe('lock');
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: { [PONDER]: false }, pools: {}, blend_in: {}, notes: { [THINK]: '旧备注' } });
    await toView('基础站姿与桥接');
    await pick(node(TO_RELAX));
    expect(inspector().textContent).toContain('基础动作，不可关闭');
    expect(within(inspector()).queryByRole('switch', { name: /^所有动作池触发/ })).toBeNull();
  });

  it('locks the blend, the hold and the switch while the avatar is not running', async () => {
    onTestFinished(ownPonder());
    await mount(toast, { offline: true });
    await toView('思考');
    await pick(node(PONDER_LOOP));
    expect(slider().disabled).toBe(true);
    expect((within(inspector()).getByRole('slider', { name: `「${PONDER_LOOP}」保持秒数` }) as HTMLInputElement).disabled).toBe(true);
    expect(within(inspector()).getByRole('switch', { name: /^所有动作池触发/ }).getAttribute('aria-disabled')).toBe('true');
  });
});
