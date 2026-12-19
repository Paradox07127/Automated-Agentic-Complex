// 动作编排 › 选中片段: its blend in and the chain's switch, triggers and note, and the reasons the avatar did not take a blend.
import { act, cleanup, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { click, inspector, mount, node, pick, PONDER, PONDER_END, PONDER_LOOP, save, THINK, toView, TO_RELAX } from './graphPage';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;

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
  it('shows a segment\'s role, length and joints, and its chain\'s triggers with their weights', async () => {
    await mount(toast);
    await toView('思考');
    const ins = await pick(node(PONDER_LOOP));
    expect(ins.textContent).toContain('第 2 段 │ 共 3 段');
    expect(ins.textContent).toContain('循环');
    expect(ins.textContent).toContain('单次循环 2 s');
    expect(ins.textContent).toContain(`来自「${PONDER}」`);
    expect(ins.textContent).toContain(`衔接「${PONDER_END}」`);
    expect([...ins.querySelectorAll<HTMLElement>('[data-drawer]')].map((x) => x.dataset.drawer)).toEqual(['session.thinking', 'think']);
    // The activity pool is the behaviour system's: its weight cannot be changed here.
    expect((within(ins.querySelector<HTMLElement>('[data-drawer="think"]')!).getByRole('spinbutton') as HTMLInputElement).disabled).toBe(true);
  });

  it('sets the blend into a clip and gives it back to the pack', async () => {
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

  it('shows on the clip why the avatar did not take its blend', async () => {
    vi.spyOn(bridge.avatar.motionOverrides, 'set').mockResolvedValueOnce({
      applied: { chains: 0, pools: 0, blend_in: 0 },
      adjusted: [{ kind: 'blend_in', key: PONDER_END, reason: 'unknown_clip' }],
    });
    await mount(toast);
    await toView('思考');
    await pick(node(PONDER_END));
    await blendTo('1');
    await save();
    expect(inspector().textContent).toContain('角色包中不存在该动作片段');
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('1 项未生效'), expect.objectContaining({ severity: 'warning' }));
  });

  it('skips a chain in every trigger through its switch, and keeps base chains on', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await toView('思考');
    await pick(node(PONDER));
    const sw = within(inspector()).getByRole('switch', { name: /^所有动作池触发/ });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await click(sw);
    expect(node(PONDER).dataset.state).toBe('lock');
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: { [PONDER]: false }, pools: {}, blend_in: {} });
    await toView('基础站姿与桥接');
    await pick(node(TO_RELAX));
    expect(inspector().textContent).toContain('基础动作，不可关闭');
    expect(within(inspector()).queryByRole('switch', { name: /^所有动作池触发/ })).toBeNull();
  });

  it('keeps one note per chain and drops it when cleared', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await toView('思考');
    await pick(node(THINK));
    const box = within(inspector()).getByRole('textbox', { name: '备注' });
    expect(box.getAttribute('maxlength')).toBe('500');
    await act(async () => void fireEvent.change(box, { target: { value: '应该放在日常或者思考' } }));
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: {}, pools: {}, blend_in: {}, notes: { [THINK]: '应该放在日常或者思考' } });
    await act(async () => void fireEvent.change(within(inspector()).getByRole('textbox', { name: '备注' }), { target: { value: '' } }));
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { chains: {}, pools: {}, blend_in: {} });
  });

  it('locks the blend, the hold, the switch and the note while the avatar is not running', async () => {
    await mount(toast, { offline: true });
    await toView('思考');
    await pick(node(PONDER_LOOP));
    expect(slider().disabled).toBe(true);
    expect((within(inspector()).getByRole('spinbutton', { name: `「${PONDER_LOOP}」保持秒数` }) as HTMLInputElement).disabled).toBe(true);
    expect((within(inspector()).getByRole('textbox', { name: '备注' }) as HTMLTextAreaElement).disabled).toBe(true);
    expect(within(inspector()).getByRole('switch', { name: /^所有动作池触发/ }).getAttribute('aria-disabled')).toBe('true');
  });
});
