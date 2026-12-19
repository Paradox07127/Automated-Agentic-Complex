// A capability band: its rows open as soon as the switch is saved on (before the backend restarts), with a restart mark and
// the restart button beside the title; the one-line description reaches screen readers; names agree between page and search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { offText } from '../../src/pages/tasks/create';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { labelOf, REGISTRY } from '../../src/pages/settings/registry';
import { setRunningPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** Saves every switch on, then has the backend run all but `off`. */
async function mount(search: string, ...off: string[]) {
  await pluginsSaved();
  setRunningPlugins(Object.fromEntries(PLUGINS.map((p) => [p.id, !off.includes(p.id)])));
  // 隐私与数据 is a 设置 group; the plug-in cards are on 功能.
  const page = search.includes('group=') ? SettingsPage : FeaturesPage;
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement | null;

describe('功能 band saved on, backend not yet running it', () => {
  it('opens its rows, marks the band as waiting for a restart and restarts the backend from there', async () => {
    await mount('&item=hooks', 'coding_sessions');
    await waitFor(() => expect(row('hooks')).not.toBeNull());
    const band = row('plugins.coding_sessions')!;
    expect(band.textContent).toContain('重启后生效');
    const restart = vi.spyOn(window.agenticComplex!.supervisor, 'restart');
    await act(async () => void fireEvent.click(within(band).getByRole('button', { name: '重启后台服务' })));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('keeps a band running and saved on without the mark', async () => {
    await mount('&item=hooks');
    await waitFor(() => expect(row('hooks')).not.toBeNull());
    expect(row('plugins.coding_sessions')!.textContent).not.toContain('重启后生效');
    expect(within(row('plugins.coding_sessions')!).queryByRole('button', { name: '重启后台服务' })).toBeNull();
  });

  it('lets screen readers read the one-line description', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    const band = row('plugins.coding_sessions')!;
    const hidden = [...band.querySelectorAll('[aria-hidden="true"]')].map((el) => el.textContent).join(' ');
    expect(hidden).not.toContain('读取本机 Claude Code 与 Codex 的会话记录');
    expect(band.textContent).toContain('读取本机 Claude Code 与 Codex 的会话记录');
  });
});

describe('功能 card state and tags', () => {
  /** A fake bridge on this page address, for its `perms=` and `feature=`. */
  const on = (query: string) => {
    window.location.hash = `#/?${query}`;
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  };
  const status = (id: string) => row(`plugins.${id}`)!.querySelector('[data-stub="StatusTag"]')!.textContent;

  it('says a card is usable, and a missing account with the way to AI 引擎', async () => {
    await mount('');
    await waitFor(() => expect(status('screen_reading')).toBe('可用'));
    cleanup();
    on('feature=account');
    await mount('');
    await waitFor(() => expect(status('light_ai')).toBe('账号未就绪'));
    const ai = row('plugins.light_ai')!;
    expect(ai.textContent).toContain('尚未配置模型连接');
    await act(async () => void fireEvent.click(within(ai).getByRole('button', { name: '前往 AI 引擎' })));
    expect(window.location.hash).toBe('#/settings?group=kernel&item=kcur&focus=set-kcur');
  });

  it('counts the permissions a card lacks and leads each to its row', async () => {
    on('perms=denied:accessibility');
    await mount('');
    await waitFor(() => expect(status('computer_use')).toBe('缺 1 项权限'));
    const card = row('plugins.computer_use')!;
    expect(within(card).getByText('屏幕录制 ✓')).toBeTruthy();
    await act(async () => void fireEvent.click(within(card).getByRole('button', { name: '辅助功能 去授权 ›' })));
    expect(window.location.hash).toBe('#/settings?group=privacy&item=accessibility&focus=set-accessibility');
  });

  it('names a prerequisite that is off, holds 打开 with that reason, and its chip lights the prerequisite card', async () => {
    pluginsOn('daily_brief');
    await mount('', 'screen_awareness');
    await waitFor(() => expect(status('daily_brief')).toBe('缺前置功能'));
    const card = row('plugins.daily_brief')!;
    expect(card.textContent).toContain('需要先开启：屏幕感知');
    expect(within(card).getByRole('button', { name: '需要：屏幕感知 未开启 ›' })).toBeTruthy();
    expect(within(row('plugins.personal_agent')!).getByText('需要：AI 对话 或 外部内核接入 ✓')).toBeTruthy();
    const open = within(card).getByRole('button', { name: '打开' });
    expect(open.getAttribute('aria-disabled')).toBe('true');
    expect(open.getAttribute('title')).toBe('需要先开启：屏幕感知');
    expect(within(row('plugins.personal_agent')!).getByRole('button', { name: '打开' }).hasAttribute('aria-disabled')).toBe(false);
    await act(async () => void fireEvent.click(within(card).getByRole('button', { name: '需要：屏幕感知 未开启 ›' })));
    await waitFor(() => expect(row('plugins.screen_awareness')!.className).toMatch(/hl/));
  });

  it('holds 打开 for a prerequisite that is off while the backend does not answer', async () => {
    on('demo=agentdoff');
    pluginsOn('daily_brief');
    await mount('', 'screen_awareness');
    await waitFor(() => expect(status('daily_brief')).toBe('未知'));
    const open = within(row('plugins.daily_brief')!).getByRole('button', { name: '打开' });
    expect(open.getAttribute('aria-disabled')).toBe('true');
    expect(open.getAttribute('title')).toBe('需要先开启：屏幕感知');
  });

  it('opens a closed 细项 again for a link to another of its rows', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.screen_reading')).not.toBeNull());
    const card = row('plugins.screen_reading')!;
    const keys = within(card).getAllByRole('button', { name: /^快捷键 .+ ›$/ });
    await act(async () => void fireEvent.click(keys[0]!));
    await waitFor(() => expect(row('hk_look')).not.toBeNull());
    await act(async () => void fireEvent.click(within(card).getByRole('button', { name: /细项/, expanded: true })));
    await waitFor(() => expect(row('hk_look')).toBeNull());
    await act(async () => void fireEvent.click(keys[1]!));
    await waitFor(() => expect(row('hk_sel')).not.toBeNull());
  });

  it('says a service is not connected and leads to its card', async () => {
    on('feature=service');
    await mount('');
    await waitFor(() => expect(status('motion_generation')).toBe('服务未连接'));
    const card = row('plugins.motion_generation')!;
    expect(card.textContent).toContain('动作生成服务未连接');
    expect(within(card).getByRole('button', { name: '前往连接服务' })).toBeTruthy();
  });

  it('is unknown while the backend does not answer, never usable', async () => {
    on('demo=agentdoff');
    await mount('');
    await waitFor(() => expect(status('screen_reading')).toBe('未知'));
    expect(row('plugins.screen_reading')!.textContent).toContain('后台服务未连接');
  });

  it('tags what a card sends without a reading switched off, its cost and its hot keys', async () => {
    await window.agenticComplex!.settings.save({ web: false });
    await mount('');
    await waitFor(() => expect(row('plugins.screen_awareness')).not.toBeNull());
    const sense = row('plugins.screen_awareness')!;
    expect(within(sense).getByText(/^送出：/).textContent).not.toContain('网页正文');
    expect(within(row('plugins.card_game')!).getByText('仅限本机运行')).toBeTruthy();
    expect(within(row('plugins.voice')!).getByText('仅限本机运行')).toBeTruthy();
    expect(within(row('plugins.screen_reading')!).getByText('按模型用量计费')).toBeTruthy();
    const keys = within(row('plugins.screen_reading')!).getAllByRole('button', { name: /^快捷键 .+ ›$/ });
    expect(keys.map((k) => k.title)).toEqual([labelOf('hk_look'), labelOf('hk_sel')]);
    await act(async () => void fireEvent.click(keys[0]!));
    // The key is set on this card itself: its 细项 opens on the row.
    await waitFor(() => expect(row('hk_look')).not.toBeNull());
  });
});

describe('names shared between pages and the settings search', () => {
  it('names the 隐私 redaction section as search does', async () => {
    await mount('&group=privacy');
    const section = REGISTRY.find((r) => r.id === 'mask')!.section;
    expect(await screen.findByRole('region', { name: section })).toBeTruthy();
  });

  it('names 派发任务与定时任务 in the tasks page refusal as the settings row does', () => {
    expect(offText('role')).toContain(labelOf('plugins.personal_agent'));
  });

  it('never sends read sessions to 任务 › 智能体会话', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    expect(row('plugins.coding_sessions')!.textContent).not.toContain('任务 › 智能体会话');
  });
});
