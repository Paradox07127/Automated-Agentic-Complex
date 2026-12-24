import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { desktopHarness } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

// Her face in the status column tells her work: the planned task and its step from `/feed` in its tip; a click opens 任务.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

const SAMPLED = 1_800_000_000;
const presenceOf = (state: string, background: { run_id: string; title: string | null }[] = []) => ({
  sampled_at: SAMPLED,
  role: { state, tool: 'read', run_id: 'r1', since: SAMPLED - 300, background, body: { activity: null, mood: null } },
});
const steps = ['读', '分组', '汇总', '统计', '写'].map((text, i) => ({ text, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending' }));
const column = () => document.querySelector('[data-surface-root]')!.textContent;
const tip = () => {
  fireEvent.mouseEnter(document.querySelector('[data-item="mood"]')!);
  return Array.from(screen.getByRole('tooltip').children, (line) => line.textContent);
};
function mountChip(on = true) {
  if (on) pluginsOn('light_ai', 'personal_agent');
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
  return h;
}

it('draws nothing but her face while she thinks or uses a tool', async () => {
  const c = mountChip();
  for (const [state, says] of [['thinking', '思考中'], ['running_tool', '在处理任务：读取文件中']] as const) {
    await c.push.presence(presenceOf(state));
    screen.getByRole('img', { name: says });
    expect(column()).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
  }
});

it('names a planned task and the step she is on of how many in the tip, and a click opens 任务', async () => {
  const c = mountChip();
  const open = vi.spyOn(c.bridge.window, 'openMain').mockImplementation(() => {});
  await c.push.presence(presenceOf('running_tool'));
  await c.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(column()).toBe('');
  expect(tip()).toEqual(['在处理任务：读取文件中', '整理本周提交周报', '统计 4/5']);
  fireEvent.click(screen.getByRole('button'));
  expect(open).toHaveBeenCalledWith(expect.stringMatching(/^\/tasks/));
});

it('keeps her own task apart from the background count, and stays a way to 任务 once every step is done', async () => {
  const c = mountChip();
  await c.push.presence(presenceOf('running_tool', [{ run_id: 'b1', title: '查资料' }]));
  expect(tip()).toEqual(['在处理任务：读取文件中', '后台任务 1 个', '查资料']);
  await c.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(tip()).toEqual(['在处理任务：读取文件中', '整理本周提交周报', '统计 4/5', '后台任务 1 个']);
  await c.push.presence(presenceOf('running_tool'));
  await c.push.event('plan', { run_id: 'r1', title: null, steps: steps.map((s) => ({ ...s, status: 'completed' })) });
  expect(tip()).toEqual(['在处理任务：读取文件中']);
  screen.getByRole('button');
});

it('names background work, and nothing of it with 派发任务与定时任务 off', async () => {
  const c = mountChip();
  await c.push.presence(presenceOf('idle', [{ run_id: 'b1', title: '查资料' }]));
  expect(tip()).toEqual(['平静', '后台任务 1 个', '查资料']);
  cleanup();
  pluginsReset();
  const off = mountChip(false);
  await off.push.presence(presenceOf('running_tool'));
  await off.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(tip()).toEqual(['在处理任务：读取文件中']);
});
