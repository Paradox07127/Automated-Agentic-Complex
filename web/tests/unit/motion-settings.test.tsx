import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { click, FIDGET, inspector, mount, pick, PONDER, save, setNumber, THINK, tierUse, toView, trigger, unsaved, WAVE } from './graphPage';
import { isDisabled } from './dom';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;

const weight = (name: string) => within(inspector()).getByRole('spinbutton', { name: `「${name}」的权重` }) as HTMLInputElement;
const entries = () => [...inspector().querySelectorAll<HTMLElement>('[data-entry]')].map((x) => x.dataset.entry);
const tier = () => trigger('空闲 · 第 1 档');

beforeEach(() => {
  Object.assign(tierUse(), { after_s: [20, 40], interval_s: [25, 60], no_repeat: 4 });
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
});
afterEach(() => {
  cleanup();
  const u = tierUse();
  delete u.after_s;
  delete u.interval_s;
  delete u.no_repeat;
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作编排 › 触发', () => {
  it('changes a weight, clamps it, shows each chain\'s share, and saves the whole pool', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await toView('思考');
    await pick(trigger('思考中'));
    expect(entries()).toEqual([THINK, PONDER]);
    await setNumber(weight(PONDER), '5');
    expect(inspector().querySelector(`[data-entry="${PONDER}"]`)!.textContent).toContain('83%');
    await setNumber(weight(THINK), '250000');
    expect(weight(THINK).value).toBe('100000');
    await setNumber(weight(THINK), '2');
    await click(within(inspector()).getByRole('button', { name: `「${THINK}」的权重：增加` }));
    expect(unsaved()).toContain('未保存 1 处');
    await save();
    expect(set).toHaveBeenCalledWith('si', { chains: {}, pools: { 'session.thinking': [{ clip: THINK, weight: 3 }, { clip: PONDER, weight: 5 }] }, blend_in: {} });
    await waitFor(() => expect(unsaved()).toBe(''));
  });

  it('adds a chain start of the same posture and takes one out, keeping at least one', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await pick(tier());
    await click(within(inspector()).getByRole('button', { name: '向「空闲 · 第 1 档」添加动作链' }));
    const offered = screen.getAllByRole('option').map((o) => o.textContent);
    expect(offered).toContain('挥手');
    expect(offered).not.toContain(FIDGET);
    await click(screen.getByRole('option', { name: '挥手' }));
    expect(entries()).toEqual([FIDGET, WAVE]);
    await click(within(inspector()).getByRole('button', { name: `移除「${FIDGET}」` }));
    expect(entries()).toEqual([WAVE]);
    expect(within(inspector()).getByRole('button', { name: '移除「挥手」' }).getAttribute('aria-disabled')).toBe('true');
    await save();
    expect(set).toHaveBeenCalledWith('si', { chains: {}, pools: { 'idle.t1': [{ clip: WAVE, weight: 1 }] }, blend_in: {} });
  });

  it('toasts a refused save with its reason and keeps the changes', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    set.mockRejectedValueOnce({ code: 'failed', detail: 'x' });
    await mount(toast);
    await pick(tier());
    await setNumber(weight(FIDGET), '4');
    await save();
    expect(toast).toHaveBeenLastCalledWith('动作设置保存失败：角色进程未接受', expect.objectContaining({ severity: 'danger' }));
    set.mockRejectedValueOnce({ code: 'character_changed', detail: '角色刚换过' });
    await save();
    expect(toast).toHaveBeenLastCalledWith('动作设置保存失败：当前角色已切换', expect.objectContaining({ severity: 'danger' }));
    set.mockRejectedValueOnce({ code: 'not_stored', detail: 'EACCES' });
    await save();
    expect(toast).toHaveBeenLastCalledWith('动作设置保存失败：无法写入配置文件', expect.objectContaining({ severity: 'danger' }));
    expect(unsaved()).toContain('未保存 1 处');
  });

  it('takes a save her renderer cannot apply as stored: the changes go and it says they are not applied', async () => {
    vi.spyOn(bridge.avatar.motionOverrides, 'set').mockRejectedValueOnce({ code: 'stored_not_applied', detail: '当前版本角色不支持动作设置' });
    await mount(toast);
    await pick(tier());
    await setNumber(weight(FIDGET), '4');
    await save();
    expect(toast).toHaveBeenLastCalledWith('设置已保存，角色进程暂未立即应用', { severity: 'warning' });
    expect(unsaved()).toBe('');
    expect(weight(FIDGET).value).toBe('4');
  });

  it('locks every write while the avatar is not running or the host switches, and can still be browsed', async () => {
    await mount(toast, { offline: true });
    await pick(tier());
    expect(weight(FIDGET).disabled).toBe(true);
    expect(isDisabled(screen.getByRole('button', { name: '保存' }))).toBe(true);
    cleanup();
    await mount(toast, { switching: true });
    await pick(tier());
    expect(weight(FIDGET).disabled).toBe(true);
  });
});
