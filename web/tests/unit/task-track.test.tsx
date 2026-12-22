import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState, StreamEvent } from '../../src/bridge/protocol';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

// 任务追踪 beside her status column: her run's task from presence, the step she is on from its `/feed` plan, a question
// waiting on the user from presence; a click opens 任务.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

const SAMPLED = 1_800_000_000;
const presenceOf = (state: string, questions = 0) => ({
  sampled_at: SAMPLED,
  role: { state, run_id: 'r1', since: SAMPLED - 300, intention: '整理周报', background: [] },
  pending: { questions: Array.from({ length: questions }, (_, i) => ({ id: `q${i}`, generation: 1, title: '问题', since: SAMPLED })) },
});
const plan = (data: Record<string, unknown>): StreamEvent => ({ event: 'plan', id: null, data: JSON.stringify(data) });

function mountChip(plugins = '') {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = `#/chip?dock=closed${plugins ? `&plugins=${plugins}` : ''}`;
  let presence: ((raw: unknown) => void) | null = null;
  const feed = new Set<(e: StreamEvent) => void>();
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => ((presence = cb), () => {}));
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => (feed.add(cb), () => void feed.delete(cb)));
  const onState = bridge.desktop.onState.bind(bridge.desktop);
  let state: ((s: DesktopState) => void) | null = null;
  let last: DesktopState | null = null;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((state = cb), onState((s) => cb((last = s)))));
  render(<ChipRoot />);
  return {
    bridge,
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    feed: (e: StreamEvent) => flush(async () => feed.forEach((f) => f(e))),
    dock: (open: boolean) => flush(async () => state?.({ ...last!, dock: { ...last!.dock, open } })),
  };
}

describe('任务追踪', () => {
  it('shows her run, the step she is on of how many, and a question waiting; a click opens 任务', async () => {
    const c = mountChip('light_ai,personal_agent');
    await c.presence(presenceOf('running_tool', 1));
    const steps = ['读', '分组', '汇总', '统计', '写'].map((text, i) => ({ text, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending' }));
    await c.feed(plan({ run_id: 'r1', title: '整理本周提交周报', steps }));
    const track = screen.getByRole('button', { name: '在任务页打开：整理本周提交周报' });
    expect(track.textContent).toBe('角色在做整理本周提交周报统计 4/5等你回答一个问题');
    const open = vi.spyOn(c.bridge.window, 'openMain').mockImplementation(() => {});
    fireEvent.click(track);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^\/tasks/));
  });

  it('keeps the step she is on after her hover buttons open and close', async () => {
    const c = mountChip('light_ai,personal_agent');
    await c.presence(presenceOf('running_tool'));
    const steps = ['读', '写'].map((text, i) => ({ text, status: i === 0 ? 'completed' : 'in_progress' }));
    await c.feed(plan({ run_id: 'r1', title: '整理本周提交周报', steps }));
    await c.dock(true);
    expect(screen.queryByRole('button', { name: /^在任务页打开/ })).toBeNull();
    await c.dock(false);
    expect(screen.getByRole('button', { name: '在任务页打开：整理本周提交周报' }).textContent).toBe('角色在做整理本周提交周报写 2/2');
  });

  it('keeps the plans of the 20 runs that changed last', async () => {
    const c = mountChip('light_ai,personal_agent');
    await c.presence(presenceOf('running_tool'));
    const steps = [{ text: '读', status: 'in_progress' }];
    await c.feed(plan({ run_id: 'r1', title: '整理本周提交周报', steps }));
    for (let i = 2; i <= 20; i++) await c.feed(plan({ run_id: `r${i}`, title: '别的任务', steps }));
    expect(screen.getByRole('button', { name: /^在任务页打开/ }).textContent).toBe('角色在做整理本周提交周报读 1/1');
    await c.feed(plan({ run_id: 'r21', title: '别的任务', steps }));
    expect(screen.getByRole('button', { name: /^在任务页打开/ }).textContent).toBe('角色在做整理周报');
  });

  it('shows the step in progress, as 任务 marks it, when the plan skips one ahead of it', async () => {
    const c = mountChip('light_ai,personal_agent');
    await c.presence(presenceOf('running_tool'));
    const steps = [{ text: '读', status: 'completed' }, { text: '分组', status: 'pending' }, { text: '汇总', status: 'in_progress' }];
    await c.feed(plan({ run_id: 'r1', title: '整理本周提交周报', steps }));
    expect(screen.getByRole('button', { name: '在任务页打开：整理本周提交周报' }).textContent).toBe('角色在做整理本周提交周报汇总 3/3');
  });

  it('shows nothing with 派发任务与定时任务 off', async () => {
    const c = mountChip();
    await c.presence(presenceOf('running_tool', 1));
    expect(screen.queryByRole('button', { name: /^在任务页打开/ })).toBeNull();
  });
});
