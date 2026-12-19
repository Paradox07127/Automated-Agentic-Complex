// A jump into work (an approval, the pending list, the jobs, the reminders) lands on a page an open plug-in shows, never on a 已关闭 wall.
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGINS, type PluginState } from '../../src/shell/plugins';
import { resolveWorkRoute } from '../../src/shell/resolveWorkRoute';

const only = (...on: Array<keyof PluginState>): PluginState =>
  Object.fromEntries(Object.keys(DEFAULT_PLUGINS).map((id) => [id, on.includes(id as keyof PluginState)])) as PluginState;

const BRIEF_SWITCH = { page: 'features', item: 'plugins.daily_brief' };

describe('resolveWorkRoute', () => {
  it('with 每日简报 and 屏幕感知 on keeps the briefing targets', () => {
    const p = only('light_ai', 'screen_awareness', 'daily_brief');
    expect(resolveWorkRoute(p, { kind: 'item', id: 'a1' })).toEqual({ page: 'overview', sel: 'a1', focus: 'item-a1' });
    expect(resolveWorkRoute(p, { kind: 'pending' })).toEqual({ page: 'overview', focus: 'pending' });
    expect(resolveWorkRoute(p, { kind: 'jobs' })).toEqual({ page: 'overview' });
    expect(resolveWorkRoute(p, { kind: 'reminders' })).toEqual({ page: 'overview', focus: 'reminders' });
  });

  it('with AI 对话 alone leads to the switches that would show them', () => {
    const p = only('light_ai');
    expect(resolveWorkRoute(p, { kind: 'item', id: 'a1' })).toEqual(BRIEF_SWITCH);
    expect(resolveWorkRoute(p, { kind: 'pending' })).toEqual(BRIEF_SWITCH);
    expect(resolveWorkRoute(p, { kind: 'jobs' })).toEqual({ page: 'features', item: 'plugins.personal_agent' });
    expect(resolveWorkRoute(p, { kind: 'reminders' })).toEqual(BRIEF_SWITCH);
  });

  it('with 派发任务与定时任务 on and 每日简报 off opens the tasks page on the item asked for; reminders, which only 每日简报 lists, go to its switch', () => {
    const p = only('light_ai', 'personal_agent');
    expect(resolveWorkRoute(p, { kind: 'item', id: 'a1' })).toEqual({ page: 'tasks', tab: 'run', sel: 'a1' });
    expect(resolveWorkRoute(p, { kind: 'pending' })).toEqual({ page: 'tasks' });
    expect(resolveWorkRoute(p, { kind: 'jobs' })).toEqual({ page: 'tasks' });
    expect(resolveWorkRoute(p, { kind: 'reminders' })).toEqual(BRIEF_SWITCH);
  });

  it('sends 智能体会话 alone to the tasks page, which lists its sessions and approvals and selects the one asked for', () => {
    const p = only('light_ai', 'coding_sessions');
    expect(resolveWorkRoute(p, { kind: 'item', id: 'a1' })).toEqual({ page: 'tasks', tab: 'run', sel: 'a1' });
    expect(resolveWorkRoute(p, { kind: 'pending' })).toEqual({ page: 'tasks' });
    expect(resolveWorkRoute(p, { kind: 'reminders' })).toEqual(BRIEF_SWITCH);
  });

  it('with 每日简报 on and 屏幕感知 off skips the briefing and leads to 屏幕感知', () => {
    const awareness = { page: 'features', item: 'plugins.screen_awareness' };
    expect(resolveWorkRoute(only('light_ai', 'daily_brief'), { kind: 'pending' })).toEqual(awareness);
    expect(resolveWorkRoute(only('light_ai', 'daily_brief'), { kind: 'reminders' })).toEqual(awareness);
    expect(resolveWorkRoute(only('light_ai', 'daily_brief', 'personal_agent'), { kind: 'jobs' })).toEqual({ page: 'tasks' });
  });

  it('with 派发任务与定时任务 on and every engine off leads to AI 对话', () => {
    expect(resolveWorkRoute(only('personal_agent'), { kind: 'jobs' })).toEqual({ page: 'features', item: 'plugins.light_ai' });
  });
});
