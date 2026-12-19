// 动作编排 › 角色建议: a trigger's proposals from agentd's motion groups (采纳 joins the draft, 忽略 hides one for this visit),
// the clips it refuses, and the editor without motion-groups.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTION_GROUPS } from '../../src/bridge/fake/motionGroups';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { Toast } from '../../src/shell/feedback';
import { click, FIDGET, inspector, mount, openFold, pick, save, toView, trigger, unsaved } from './graphPage';

const RELAX_SP = 'relax_sp';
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

const proposals = () => [...inspector().querySelectorAll<HTMLElement>('[data-proposal]')].map((r) => r.dataset.proposal);
const proposal = (clip: string) => inspector().querySelector<HTMLElement>(`[data-proposal="${clip}"]`)!;
const entries = () => [...inspector().querySelectorAll<HTMLElement>('[data-entry]')].map((x) => x.dataset.entry);
const tier = async () => {
  await pick(trigger('空闲 · 第 1 档'));
  await waitFor(() => expect(proposals().length).toBeGreaterThan(0));
};

describe('动作编排 › 角色建议', () => {
  it('takes a proposal as a chain of the trigger with its weight, saved by the one 保存', async () => {
    const x = MOTION_GROUPS.pools['idle.t1']!.proposal.find((p) => p.clip === RELAX_SP)!;
    x.weight = 3;
    try {
      const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
      await mount(toast);
      await tier();
      expect(proposals()).toEqual([RELAX_SP, 'idle_b', 'stretch_a']);
      await click(within(proposal(RELAX_SP)).getByRole('button', { name: '采纳' }));
      expect(entries()).toEqual([FIDGET, RELAX_SP]);
      expect(proposals()).not.toContain(RELAX_SP);
      expect(set).not.toHaveBeenCalled();
      await save();
      expect(set).toHaveBeenCalledWith('si', { chains: {}, pools: { 'idle.t1': [{ clip: FIDGET, weight: 1 }, { clip: RELAX_SP, weight: 3 }] }, blend_in: {} });
    } finally {
      x.weight = 1;
    }
  });

  it('忽略 hides a proposal without a save', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    await tier();
    await click(within(proposal(RELAX_SP)).getByRole('button', { name: '忽略' }));
    expect(proposals()).toEqual(['idle_b', 'stretch_a']);
    expect(entries()).toEqual([FIDGET]);
    expect(unsaved()).toBe('');
    expect(set).not.toHaveBeenCalled();
  });

  it('lists the clips a trigger refuses with the reason', async () => {
    await mount(toast);
    await toView('思考');
    await pick(trigger('思考中'));
    await waitFor(() => expect(proposals()).toEqual(['think_b']));
    await openFold('未收录');
    expect(inspector().textContent).toContain('无法回到基础站姿');
  });

  it('a failed motion-groups read shows one ErrBar with retry while the triggers still work', async () => {
    const real = bridge.agentd.request.bind(bridge.agentd);
    let fail = true;
    vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
      fail && path.endsWith('/motion-groups') ? Promise.resolve({ status: 404, body: null, error: { code: 'motion_graph_missing' } }) : real(method, path, body),
    );
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount(toast);
    const alert = await screen.findByRole('alert');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(alert.textContent).toContain('读取动作池失败');
    await pick(trigger('空闲 · 第 1 档'));
    await click(within(inspector()).getByRole('button', { name: `「${FIDGET}」的权重：增加` }));
    await save();
    expect(set).toHaveBeenCalledTimes(1);
    fail = false;
    await click(within(alert).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
