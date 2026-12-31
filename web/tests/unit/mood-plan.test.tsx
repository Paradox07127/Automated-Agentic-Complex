import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import type { DesktopPresence } from '../../src/surfaces/desktop/tags/presence';
import { desktopHarness, state } from './desktopHarness';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

// The mark of her work and her face in the status column: the planned task and its step from `/feed` in their tips; a click opens 任务.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

const SAMPLED = 1_800_000_000;
const presenceOf = (state: string, background: { run_id: string; title: string | null; tool: 'web' | null }[] = []): DesktopPresence => ({
  sampled_at: SAMPLED,
  role: { state, tool: 'read', run_id: 'r1', since: SAMPLED - 300, background, failed: [], body: { activity: null, mood: null, mood_why: null } },
});
const steps = ['读', '分组', '汇总', '统计', '写'].map((text, i) => ({ text, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending' }));
const column = () => document.querySelector('[data-surface-root]')!.textContent;
const tip = (item = 'run') => {
  fireEvent.mouseEnter(document.querySelector(`[data-item="${item}"]`)!);
  return Array.from(screen.getByRole('tooltip').children, (line) => line.textContent);
};
/** The status column with the pointer on her, which shows all that goes on. */
async function mountChip(on = true) {
  if (on) pluginsOn('light_ai', 'personal_agent');
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
  await h.push.state(state({ dock: { open: false, side: 'right', compact: false, over: true }, plugins: on ? ['light_ai', 'personal_agent'] : ['light_ai'] }));
  return h;
}

it('writes nothing beside her while she thinks or uses a tool', async () => {
  const c = await mountChip();
  for (const [state, says] of [['thinking', '思考中'], ['running_tool', '读取文件中']] as const) {
    await c.push.presence(presenceOf(state));
    expect(document.querySelector('[data-item="run"] > [aria-label]')!.getAttribute('aria-label')).toBe(says);
    expect(column()).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
  }
});

it('names a planned task and the step she is on of how many in the tip, and a click opens 任务', async () => {
  const c = await mountChip();
  await c.push.presence(presenceOf('running_tool'));
  await c.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(column()).toBe('');
  expect(tip()).toEqual(['读取文件中', '整理本周提交周报', '统计 4/5']);
  expect(tip('mood')).toEqual(['在处理任务：读取文件中', '整理本周提交周报', '统计 4/5']);
  for (const button of screen.getAllByRole('button')) fireEvent.click(button);
  expect(c.openMain.mock.calls).toEqual([[expect.stringMatching(/^\/tasks/)], [expect.stringMatching(/^\/tasks/)]]);
});

it('keeps her own task apart from the background count, and stays a way to 任务 once every step is done', async () => {
  const c = await mountChip();
  await c.push.presence(presenceOf('running_tool', [{ run_id: 'b1', title: '查资料', tool: 'web' }]));
  expect(tip()).toEqual(['读取文件中']);
  expect(tip('jobs')).toEqual(['后台任务 1 个', '查资料 │ 上网查资料中']);
  expect(tip('mood')).toEqual(['在处理任务：读取文件中', '后台任务 1 个', '查资料']);
  await c.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(tip()).toEqual(['读取文件中', '整理本周提交周报', '统计 4/5']);
  await c.push.presence(presenceOf('running_tool'));
  await c.push.event('plan', { run_id: 'r1', title: null, steps: steps.map((s) => ({ ...s, status: 'completed' })) });
  expect(tip()).toEqual(['读取文件中']);
  expect(screen.getAllByRole('button')).toHaveLength(2);
});

it('names background work, and nothing of it with 派发任务与定时任务 off', async () => {
  const c = await mountChip();
  await c.push.presence(presenceOf('idle', [{ run_id: 'b1', title: '查资料', tool: null }]));
  expect(tip('mood')).toEqual(['平静', '后台任务 1 个', '查资料']);
  cleanup();
  pluginsReset();
  const off = await mountChip(false);
  await off.push.presence(presenceOf('running_tool'));
  await off.push.event('plan', { run_id: 'r1', title: '整理本周提交周报', steps });
  expect(tip()).toEqual(['读取文件中']);
});
