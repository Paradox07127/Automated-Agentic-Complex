// 动作编排 › 触发: a trigger's draw times, the chains it draws with their weights, adding and taking one out, giving the pool back
// to the pack, and 保存 through avatar.motionOverrides.set with each of its answers.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { Toast } from '../../src/shell/feedback';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { triggerWhen } from '../../src/pages/character/graph/layout';
import { poolsOf } from '../../src/pages/character/graph/pools';
import { click, FIDGET, inspector, mount, page, pick, PONDER, save, setNumber, THINK, tierUse, toView, trigger, unsaved, WAVE } from './graphPage';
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
  it('says the pack needs a rebuild when it has no motion graph, without an error', async () => {
    await bridge.character.switchTo('voice_a');
    render(<QueryClientProvider client={createQueryClient()}>{page(toast, { character: 'voice_a' })}</QueryClientProvider>);
    expect(await screen.findByText('该角色包尚未生成动作图，请重新构建角色包')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('reads the tier draw times off the graph and opens on the first idle tier', async () => {
    const t1 = poolsOf(MOTION_GRAPH as unknown as MotionGraph).find((p) => p.key === 'idle.t1')!;
    expect(t1).toMatchObject({ after_s: [20, 40], interval_s: [25, 60], no_repeat: 4 });
    // The node says when it first draws; the inspector adds how often after that.
    expect(triggerWhen(t1)).toBe('20–40 秒后');
    expect(triggerWhen({ ...t1, posture: 'sit', after_s: [120, 240], interval_s: [90, 180] })).toBe('2–4 分钟后');
    await mount(toast);
    expect(tier().textContent).toContain('20–40 秒后');
    await pick(tier());
    expect(inspector().textContent).toContain('之后每 25–60 秒');
    expect(inspector().textContent).toContain('最近 4 条不重复');
    expect(entries()).toEqual([FIDGET]);
  });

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

  it('says on the trigger why the avatar did not take its pool at the last save', async () => {
    vi.spyOn(bridge.avatar.motionOverrides, 'set').mockResolvedValueOnce({
      applied: { chains: 0, pools: 0, blend_in: 0 },
      adjusted: [{ kind: 'pool', key: 'idle.t1', reason: 'unknown_clip' }],
    });
    await mount(toast);
    await pick(tier());
    await setNumber(weight(FIDGET), '2');
    await save();
    expect(toast).toHaveBeenLastCalledWith('已保存 │ 1 项未生效', { severity: 'warning' });
    expect(inspector().textContent).toContain('上次保存未生效：存在角色包未包含的动作片段');
  });

  it('gives a stored pool back to the pack, and undo takes that back', async () => {
    await bridge.avatar.motionOverrides.set('si', { chains: {}, pools: { 'idle.t1': [{ clip: FIDGET, weight: 3 }] }, blend_in: {} });
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await pick(tier());
    expect(weight(FIDGET).value).toBe('3');
    await click(within(inspector()).getByRole('button', { name: '恢复默认' }));
    expect(weight(FIDGET).value).toBe('1');
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(weight(FIDGET).value).toBe('3');
    await click(within(inspector()).getByRole('button', { name: '恢复默认' }));
    await save();
    expect(set).toHaveBeenCalledWith('si', { chains: {}, pools: {}, blend_in: {} });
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

  it('says the shell\'s reason when the settings cannot be read, and keeps a raw error off the page', async () => {
    const get = vi.spyOn(bridge.avatar.motionOverrides, 'get').mockRejectedValueOnce({ code: 'failed', detail: '后台服务未连接' });
    render(<QueryClientProvider client={createQueryClient()}>{page(toast)}</QueryClientProvider>);
    expect((await screen.findByRole('alert')).textContent).toContain('读取动作设置失败：后台服务未连接');
    get.mockRejectedValueOnce({ code: 'invalid_args', detail: 'character of 1–64 bytes' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('读取动作设置失败：操作未能完成'));
    expect(screen.getByRole('alert').textContent).not.toContain('bytes');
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
