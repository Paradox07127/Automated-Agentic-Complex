import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import { ToastHost } from '../../src/shell/toast';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { getBridge } from '../../src/bridge';
import { labelOf } from '../../src/pages/settings/registry';
import { pluginKey } from '../../src/shell/plugins';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { useEffect } from 'react';
import { AgentdCallError } from '../../src/bridge/agentd';
import { useSettings } from '../../src/pages/settings/ctx';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import { SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const client = () => createQueryClient();

async function mount(search: string, page = SettingsPage) {
  await pluginsSaved();
  const root = createRootRoute({ component: page });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe(' 说话: a row under 主动 while 主动 is not chosen', () => {
  it('a deep link to 免打扰时段 lands on 会不会主动找你, the row that brings it back', async () => {
    const seen: Element[] = [];
    const prev = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this);
    };
    try {
      await mount('&item=quiet_hours', FeaturesPage);
      const when = (await screen.findByRole('radiogroup', { name: '主动交互' })).closest('[data-row="speakWhen"]') as HTMLElement;
      expect(document.querySelector('[data-row="quiet_hours"]')).toBeNull();
      await waitFor(() => expect(when.hasAttribute('data-sel')).toBe(true));
      expect(seen).toContain(document.getElementById('set-speakWhen'));
    } finally {
      Element.prototype.scrollIntoView = prev;
    }
  });
});

describe(' 界面语言', () => {
  it('says the change in the language just picked', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    render(<ToastHost />);
    try {
      await mount('&item=uiLang');
      await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '界面语言' })));
      await act(async () => void fireEvent.click(screen.getByRole('option', { name: 'English' })));
      await waitFor(() => expect(i18n.language).toBe('en'));
      const changed = i18n.t('settings:model.changed', { label: i18n.t('settingsItems:items.ui_language') });
      await waitFor(() => expect(screen.getByText(changed)).toBeTruthy());
      expect(screen.queryByText(/已更改/)).toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });
});

describe(' a setting with no row of its own', () => {
  // A settings row is selected; a card and the character's rows flash.
  const lit = (id: string) => {
    const el = document.querySelector(`[data-row="${id}"]`);
    return el?.hasAttribute('data-sel') ? 'data-sel' : (el?.className ?? '');
  };

  it('a link to it lands on the row that writes it', async () => {
    const seen: Element[] = [];
    const prev = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this);
    };
    try {
      // A plug-in's own switch picks its node on 功能's canvas.
      await mount('&item=agent_sessions', FeaturesPage);
      await waitFor(() => expect(document.querySelector('[data-node="coding_sessions"]')?.getAttribute('aria-pressed')).toBe('true'));
      cleanup();
      for (const [item, group, row] of [['grain', null, 'wintext'], ['beh.pat', 'behavior', 'beh.touch']] as const) {
        await (group ? mount(`&group=${group}&item=${item}`) : mount(`&item=${item}`, FeaturesPage));
        await waitFor(() => expect(lit(row)).toMatch(/hl|data-sel/));
        await waitFor(() => expect(seen).toContain(document.getElementById(`set-${row}`)));
        cleanup();
      }
    } finally {
      Element.prototype.scrollIntoView = prev;
    }
  });
});

describe(' states and navigation', () => {
  it('error: a config.json group says the read failed and stays read-only; agentd groups are unaffected', async () => {
    await mount('&state=error&group=privacy');
    // Shown once above the group; disabled switches keep it as their hidden description.
    expect((await screen.findAllByText('读取设置失败，这一组暂不能修改')).filter((el) => !el.closest('[hidden]'))).toHaveLength(1);
    expect(screen.getByRole('region', { name: '外发总览' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: '发送前脱敏敏感信息' }).getAttribute('aria-disabled')).toBe('true');
    cleanup();
    await mount('&state=error&group=kernel');
    expect(await screen.findByRole('region', { name: '当前 AI 引擎' })).toBeTruthy();
    expect(screen.queryByText(/读取设置失败/)).toBeNull();
  });

  it('error: a config file the system cannot open says so and where to find it, without the system\'s raw text or path', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    const why = 'The file “/Users/someone/Library/Application Support/Agentic Complex/config.json” couldn’t be opened because there is no such file.';
    window.agenticComplex = { ...fake, app: { ...fake.app, action: async () => { throw Object.assign(new Error(why), { code: 'failed', detail: why }); } } };
    render(<ToastHost />);
    await mount('&state=error&group=privacy');
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '打开配置文件' })));
    const said = await screen.findByText('系统没能打开配置文件，请在数据文件夹中找到 config.json，用文本编辑器打开');
    expect(said.textContent).not.toContain('/Users/');
    expect(said.textContent).not.toContain(i18n.t('settings:page.configCannotOpen'));
  });

  it('loading: 功能\'s canvas waits for config.json too, so its plug-in settings are not shown unread', async () => {
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&state=loading'] }) });
    render(
      <QueryClientProvider client={client()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.querySelector('[data-stub="Region"][data-state="loading"]')).not.toBeNull());
    expect(document.querySelector('[data-stub="Canvas"], [data-row]')).toBeNull();
  });

  it('keeps a confirm open while its action runs, and its end closes only that confirm', async () => {
    let finish!: () => void;
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, settings: { ...fake.settings, wipeLocalData: () => new Promise<void>((r) => (finish = r)) } };
    await mount('&group=privacy');
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '删除全部' })));
    const paper = () => screen.queryByRole('dialog');
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '删除全部' })));
    expect(within(paper()!).getByRole('button', { name: '正在处理…' })).toBeTruthy();
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    await act(async () => void fireEvent.mouseDown(document.querySelector('[data-stub="SettingsConfirm"]')!));
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '取消' })));
    expect(paper()?.textContent).toContain('删除所有本地数据？');
    await act(async () => finish());
    expect(paper()).toBeNull();
  });

  it('says why a confirmed action failed and what can be done now', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    function Ask() {
      const { model } = useSettings();
      useEffect(() => model.ask({ title: '继续吗？', confirmLabel: '继续', onConfirm: () => Promise.reject(new AgentdCallError(0, 'offline', undefined, null, 'offline')) }), []);
      return <SettingsOverlays />;
    }
    render(<><ToastHost /><SettingsHost><Ask /></SettingsHost></>);
    const paper = await waitFor(() => document.querySelector('[data-stub="SettingsConfirm"]') as HTMLElement);
    await act(async () => fireEvent.click(within(paper).getByRole('button', { name: '继续' })));
    const said = await screen.findByText(/^未能完成「继续」/);
    expect(said.textContent).toContain('后台服务未运行');
    expect(said.textContent).toContain('再试一次');
  });

  it('the list column marks that rows lie below its bottom edge until it is scrolled to the end', async () => {
    await mount('&group=about');
    const list = (await screen.findByRole('region', { name: labelOf('ver') })).closest('[data-g="content"]')!.parentElement as HTMLElement;
    let top = 0;
    Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(list, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => void (top = v) });
    fireEvent.scroll(list);
    expect(list.hasAttribute('data-more')).toBe(true);
    top = 600;
    fireEvent.scroll(list);
    expect(list.hasAttribute('data-more')).toBe(false);
  });
});

describe(' 功能\'s cards', () => {
  it('read the plug-ins again once the AI engine turns ready, so 账号未就绪 goes without reopening the page', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    let ready = false;
    const feeds = new Set<(e: StreamEvent) => void>();
    window.agenticComplex = {
      ...fake,
      feed: { subscribe: (on) => (feeds.add(on), () => void feeds.delete(on)) },
      agentd: {
        ...fake.agentd,
        request: async <T,>(...args: Parameters<typeof fake.agentd.request>) => {
          const r = await fake.agentd.request<Record<string, unknown>>(...args);
          const path = args[1];
          // agentd before its first runtime scan: the kernel not ready, so every model plug-in lacks its account.
          if (path.startsWith('/character/runtime')) return { ...r, body: { ...r.body, ready, error: ready ? null : 'runtime_not_scanned' } } as AgentdResponse<T>;
          if (path === '/plugins' && !ready) {
            const plugins = (r.body!.plugins as Array<{ id: string }>).map((p) => (p.id === 'light_ai' ? { ...p, state: 'missing_account', account: { ready: false, error: null } } : p));
            return { ...r, body: { ...r.body, plugins } } as AgentdResponse<T>;
          }
          return r as AgentdResponse<T>;
        },
      },
    };
    await mount('', FeaturesPage);
    const card = () => document.querySelector(`[data-row="${pluginKey('light_ai')}"]`)?.textContent ?? '';
    await waitFor(() => expect(card()).toContain('账号未就绪'));
    ready = true;
    act(() => feeds.forEach((on) => on({ event: 'runtime', id: null, data: JSON.stringify({ revision: 1 }) })));
    await waitFor(() => expect(card()).not.toContain('账号未就绪'));  });
});

describe(' keyboard and search', () => {
  it('↓ on a table row moves to the next row of that table, not to the next setting', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=kernel&item=kernel');
    const grid = await screen.findByRole('grid');
    const rows = await waitFor(() => {
      const found = [...grid.querySelectorAll<HTMLElement>('tr[data-row-id]')];
      expect(found.length).toBeGreaterThan(1);
      return found;
    });
    rows[0]!.focus();
    fireEvent.keyDown(rows[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows[1]);
  });

  it('a link to a row while a search is typed shows that row, not the search', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    const router = await mount('&group=general');
    fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: '截图' } });
    expect(await screen.findByRole('list', { name: /^搜索结果/ })).toBeTruthy();
    await act(() => router.navigate({ to: '/', search: { still: '1', view: 'list', group: 'privacy', item: 'microphone' } }));
    await waitFor(() => expect(screen.queryByRole('list', { name: /^搜索结果/ })).toBeNull());
    expect(document.querySelector('[data-row="microphone"]')).not.toBeNull();
  });

  it('finds the rows of a plug-in switched on that waits for the restart, as its group shows them', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'coding_sessions'));
    await pluginsSaved();
    await getBridge().settings.save({ [pluginKey('coding_sessions')]: true });
    const root = createRootRoute({ component: SettingsPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&view=list&group=general'] }) });
    render(
      <QueryClientProvider client={client()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const label = labelOf('hooks');
    fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: label } });
    const results = await screen.findByRole('list', { name: /^搜索结果/ });
    await waitFor(() => expect(within(results).queryByRole('button', { name: new RegExp(label) })).not.toBeNull());
  });
});

describe(' 快捷键', () => {
  it('shows which hotkey is recording and restores its button when recording is cancelled', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    let cancel: (value: null) => void = () => {};
    const result = new Promise<null>((resolve) => { cancel = resolve; });
    window.agenticComplex = { ...fake, capabilities: { ...fake.capabilities, hotkeys: true }, settings: { ...fake.settings, recordHotkey: () => result } };
    await mount('&group=keys');
    const first = await screen.findAllByRole('button', { name: '更改' });
    fireEvent.click(first[0]!);
    await screen.findByText('按下新快捷键，Esc 取消');
    expect(first[0]!.getAttribute('aria-busy')).toBe('true');
    expect(first[1]!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => cancel(null));
    expect(first[0]!.textContent).toContain('更改');
    expect(first[1]!.hasAttribute('aria-disabled')).toBe(false);
  });
});

describe('AI 引擎 while the background service is out', () => {
  const offline = () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex.agentd.connection = async () => 'offline';
  };
  afterEach(() => localStorage.clear());

  it('says the restart a plug-in switch started is under way, with no red and no restart key', async () => {
    offline();
    pluginsOn('daily_brief');
    localStorage.setItem('ef.settings.pendingRestart', JSON.stringify({ 'plugins.daily_brief': { at: Date.now(), old: false } }));
    await mount('&group=kernel');
    expect((await screen.findAllByText('正在重启后台服务以开启「每日简报」，通常需要几十秒')).length).toBeGreaterThan(0);
    expect(screen.queryByText('后台服务未运行，AI 引擎相关配置暂为只读')).toBeNull();
    expect(screen.queryByRole('button', { name: '重启后台服务' })).toBeNull();
  });

  it('says it is not running, with its restart key, when no switch restarted it', async () => {
    offline();
    await mount('&group=kernel');
    expect(await screen.findByText('后台服务未运行，AI 引擎相关配置暂为只读')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '重启后台服务' }).length).toBeGreaterThan(0);
  });
});
