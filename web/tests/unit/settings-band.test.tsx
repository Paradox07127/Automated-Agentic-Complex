// A feature card on 功能's list: a restart it waits for, a missing account, service or permission, each as a tag leading to the
// fix; its facts and 细项 », which open its rows on the canvas; the one-line description reaches screen readers; names agree
// between page and search.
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

const fact = (card: HTMLElement, name: string | RegExp) => within(card).getByRole('button', { name });

describe('功能 card saved on, backend not yet running it', () => {
  it('says it waits for a restart and restarts the backend from that tag', async () => {
    await mount('', 'coding_sessions');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    const card = row('plugins.coding_sessions')!;
    const restart = vi.spyOn(window.agenticComplex!.supervisor, 'restart');
    await act(async () => void fireEvent.click(fact(card, '重启后生效')));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('says nothing of a restart for a card running and saved on', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    expect(row('plugins.coding_sessions')!.textContent).not.toContain('重启后生效');
  });

  it('lets screen readers read the one-line description', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.coding_sessions')).not.toBeNull());
    const card = row('plugins.coding_sessions')!;
    const hidden = [...card.querySelectorAll('[aria-hidden="true"]')].map((el) => el.textContent).join(' ');
    expect(hidden).not.toContain('会话记录');
    expect(card.textContent).toContain('角色读本机 Claude Code 和 Codex 的会话记录');
  });
});

describe('功能 card facts', () => {
  /** A fake bridge on this page address, for its `perms=` and `feature=`. */
  const on = (query: string) => {
    window.location.hash = `#/?${query}`;
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  };

  it('says nothing of a usable card, and a missing account with the way to AI 引擎', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.screen_reading')).not.toBeNull());
    for (const card of document.querySelectorAll<HTMLElement>('[data-stub="FeatureCard"]')) expect(within(card).queryByText('可用')).toBeNull();
    cleanup();
    on('feature=account');
    await mount('');
    await waitFor(() => expect(row('plugins.light_ai')!.textContent).toContain('账号未就绪'));
    const ai = row('plugins.light_ai')!;
    expect(fact(ai, '账号未就绪').title).toContain('尚未配置模型连接');
    await act(async () => void fireEvent.click(fact(ai, '账号未就绪')));
    expect(window.location.hash).toBe('#/settings?group=kernel&item=kcur&focus=set-kcur');
  });

  it('ticks a granted permission and leads a missing one to its row', async () => {
    on('perms=denied:accessibility');
    await mount('');
    await waitFor(() => expect(row('plugins.computer_use')).not.toBeNull());
    const card = row('plugins.computer_use')!;
    expect(within(card).getByText('屏幕录制').dataset.tone).toBe('ok');
    await act(async () => void fireEvent.click(fact(card, '辅助功能 · 未授权')));
    expect(window.location.hash).toBe('#/settings?group=privacy&item=accessibility&focus=set-accessibility');
  });

  it('names a prerequisite that is off, which opens that plug-in on the canvas; one that is on, ticked', async () => {
    pluginsOn('daily_brief');
    await mount('', 'screen_awareness');
    await waitFor(() => expect(row('plugins.daily_brief')).not.toBeNull());
    const card = row('plugins.daily_brief')!;
    expect(within(row('plugins.personal_agent')!).getByText('要开：AI 对话').dataset.tone).toBe('ok');
    await act(async () => void fireEvent.click(fact(card, '要开：屏幕感知')));
    await waitFor(() => expect(document.querySelector('[data-node="screen_awareness"]')?.getAttribute('aria-pressed')).toBe('true'));
  });

  it('opens 细项 » on the canvas with the card picked and its rows beside it', async () => {
    await mount('');
    await waitFor(() => expect(row('plugins.screen_reading')).not.toBeNull());
    await act(async () => void fireEvent.click(within(row('plugins.screen_reading')!).getByRole('button', { name: /细项/ })));
    await waitFor(() => expect(document.querySelector('[data-node="screen_reading"]')?.getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(screen.getByRole('complementary').querySelector('[data-row="hk_look"]')).not.toBeNull());
  });

  it('says a service is not connected and leads to its card', async () => {
    on('feature=service');
    await mount('');
    await waitFor(() => expect(row('plugins.motion_generation')!.textContent).toContain('服务未连接'));
    expect(fact(row('plugins.motion_generation')!, '服务未连接').title).toContain('动作生成服务未连接');
  });

  it('is unknown while the backend does not answer, never usable', async () => {
    on('demo=agentdoff');
    await mount('');
    await waitFor(() => expect(row('plugins.screen_reading')!.textContent).toContain('未知'));
    expect(within(row('plugins.screen_reading')!).getByText('未知').title).toContain('后台服务未连接');
  });

  it('tags what a card sends without a reading switched off, its cost and its hot keys, each key leading to its row', async () => {
    await window.agenticComplex!.settings.save({ web: false });
    await mount('');
    await waitFor(() => expect(row('plugins.screen_awareness')).not.toBeNull());
    const sense = row('plugins.screen_awareness')!;
    expect(within(sense).getByText(/^送出：/).textContent).not.toContain('网页正文');
    expect(within(row('plugins.card_game')!).getByText('仅限本机运行')).toBeTruthy();
    expect(within(row('plugins.voice')!).getByText('仅限本机运行')).toBeTruthy();
    // The fake bridge's AI engine signs in by itself (Codex on its own login).
    await waitFor(() => expect(within(row('plugins.screen_reading')!).getByText('用你自己的账号和额度')).toBeTruthy());
    const keys = [...row('plugins.screen_reading')!.querySelectorAll<HTMLElement>('button[title]')].filter((k) => k.title.length > 0);
    expect(keys.map((k) => k.title)).toEqual([labelOf('hk_look'), labelOf('hk_sel')]);
    await act(async () => void fireEvent.click(keys[0]!));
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
