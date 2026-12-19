// Settings page (prototype-v3/pages/settings.*): outbound plate, gate plate, page keys, wording, sparse and error demos.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pageKeys } from '../../src/pages/settings/groups/Keys';
import { RIGHT } from '../../src/pages/home/rightKeys';
import { pageRoutes } from '../../src/shell/registry';
import { PAGES } from '../../src/surfaces/desktop/cmd/console/Tiles';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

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
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe(' 观察: 外发总览 plate', () => {
  it('reads in three columns: what she reads, what happens before sending, and where it goes', async () => {
    await mount('&group=privacy');
    const plate = await screen.findByRole('region', { name: '外发总览' });
    expect(plate.textContent).toContain('外部数据流向');
    for (const head of ['读取的内容', '发送前', '送到哪里']) expect(within(plate).getByText(head)).toBeTruthy();
    expect(within(plate).getByRole('button', { name: /^发送前脱敏敏感信息：(开启|关闭|未读取)，前往设置$/ })).toBeTruthy();
    expect(within(plate).getByRole('button', { name: /^模型服务：.+，前往设置$/ })).toBeTruthy();
  });

  it('counts no screenshots of its own: its link lands on 每日简报 › 时间', async () => {
    await mount('&group=privacy');
    const plate = await screen.findByRole('region', { name: '外发总览' });
    window.location.hash = '';
    fireEvent.click(within(plate).getByRole('button', { name: /在每日简报查看今日截图/ }));
    expect(window.location.hash).toBe('#/overview?tab=tm');
  });

  it('a type in the plate opens its setting row, on 功能 where the readings are', async () => {
    await mount('&group=privacy');
    const plate = await screen.findByRole('region', { name: '外发总览' });
    const chip = within(plate).getAllByRole('button', { name: /截图|窗口文字|网页|输入|操作/ })[0]!;
    window.location.hash = '';
    await act(async () => fireEvent.click(chip));
    expect(window.location.hash).toMatch(/^#\/features\?item=\w+&focus=set-\w+/);
  });
});

describe('a link to the former 数据 group', () => {
  it('is not taken: it lands on the default group', async () => {
    await mount('&group=data');
    await waitFor(() => expect(screen.getByRole('tab', { name: /^通用/ }).getAttribute('aria-selected')).toBe('true'));
    expect(document.querySelector('[data-row="archive"]')).toBeNull();
  });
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

  it('the dropdown-open demo opens a row select that is always there', async () => {
    await mount('&group=general&demo=dropdown-open');
    expect(await screen.findByRole('listbox')).toBeTruthy();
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

  it('a waiting restart\'s name in the bottom bar opens that row, on 功能 for a plug-in', async () => {
    localStorage.setItem('ef.settings.pendingRestart', JSON.stringify({ 'plugins.harness_bridge': { at: Date.now() + 3_600_000, old: false } }));
    try {
      await mount('&group=general');
      window.location.hash = '';
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: '外部内核接入' })));
      expect(window.location.hash).toBe('#/features?item=plugins.light_ai&focus=set-plugins.light_ai');
    } finally {
      localStorage.clear();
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
    expect(await screen.findByRole('region', { name: '当前内核' })).toBeTruthy();
    expect(screen.queryByText(/读取设置失败/)).toBeNull();
  });

  it('loading: only a config.json group waits for it', async () => {
    await mount('&state=loading&group=privacy');
    await waitFor(() => expect(document.querySelector('[data-stub="Region"][data-state="loading"]')).not.toBeNull());
    expect(screen.queryByRole('region', { name: '外发总览' })).toBeNull();
    cleanup();
    await mount('&state=loading&group=kernel');
    expect(await screen.findByRole('region', { name: '当前内核' })).toBeTruthy();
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

  it('a link naming a row\'s former group opens the group the row is in now, with the row', async () => {
    await mount('&group=privacy&item=webAccess');
    const nav = await screen.findByRole('tablist', { name: '设置分组' });
    await waitFor(() => expect(within(nav).getByRole('tab', { name: /AI 引擎|AI引擎/ }).getAttribute('aria-selected')).toBe('true'));
    await waitFor(() => expect(document.querySelector('[data-row="webAccess"]')).not.toBeNull());
  });

  it('opens on 通用 with every group tab shown, marks the open group and switches group from the tabs', async () => {
    await mount('');
    const nav = await screen.findByRole('tablist', { name: '设置分组' });
    expect(screen.queryByRole('radiogroup', { name: '设置范围' })).toBeNull();
    expect(within(nav).getByRole('tab', { name: /通用/ }).getAttribute('aria-selected')).toBe('true');
    expect(within(nav).getAllByRole('tab').map((t) => t.textContent?.replace(/[^一-龥A-Z]/g, '').slice(0, 3))).toEqual(['通用', '角色与', '画面', 'AI引', '隐私与', '快捷键', '关于']);
    for (const name of ['外观', '语言', '桌面显示', '启动']) expect(await screen.findByRole('region', { name })).toBeTruthy();
    await act(async () => fireEvent.click(within(nav).getByRole('tab', { name: /隐私/ })));
    expect(await screen.findByRole('region', { name: '外发总览' })).toBeTruthy();
  });

  it('marks a row on 功能 that needs attention, while no 设置 tab is left for the plug-in rows', async () => {
    await mount('&item=tts', FeaturesPage);
    await waitFor(() => expect(document.querySelector('[data-row="tts"] [data-k="attn"]')?.textContent).toBe('需要注意'));
    expect(screen.queryByRole('tablist', { name: '设置分组' })).toBeNull();
  });

  it('opens an unknown group, an object key or the old 模型 group alike, on the default group', async () => {
    for (const g of ['constructor', 'toString', 'model', 'nope']) {
      await mount(`&group=${g}`);
      const nav = await screen.findByRole('tablist', { name: '设置分组' });
      expect(within(nav).getByRole('tab', { name: /通用/ }).getAttribute('aria-selected'), g).toBe('true');
      cleanup();
    }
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

});

describe(' 快捷键', () => {
  it('lists the main-window page keys exactly as the sidebar routes', () => {
    const keyed = pageRoutes.filter((r) => /^⌘(\d|,)$/.test(r.hotkey ?? ''));
    // The table runs in key order; the menus run in route order.
    const byId = <T extends readonly [string, ...unknown[]]>(rows: T[]) => [...rows].sort((a, b) => a[0].localeCompare(b[0]));
    expect(byId(pageKeys().map(([id, title, key]) => [id, title, key] as const))).toEqual(byId(keyed.map((r) => [r.id, r.title, r.hotkey] as const)));
  });

  it('has the same page keys in the console, the home page and the shell menu as in route.ts', () => {
    const key = (id: string) => pageRoutes.find((r) => r.id === id)?.hotkey;
    for (const p of PAGES) expect(p.hotkey, `Tiles.tsx ${p.id}`).toBe(key(p.id));
    for (const s of RIGHT) if (s.hotkey && s.to) expect(s.hotkey, `rightKeys.ts ${s.id}`).toBe(key(s.to.page));
    // The shell must not import the page registry, so its table is read as text: [id, label, key after Command+, route].
    const menu = readFileSync(resolve(__dirname, '../../../app/electron/src/main/menus/app.ts'), 'utf8');
    const rows = [...menu.matchAll(/\['(?:go\.)?(\w+)', '\w+', '(.)', '(\/\w+)'\]/g)].map(([, id, k, path]) => [id!, `⌘${k}`, path!] as const);
    const keyed = pageRoutes.filter((r) => /^⌘(\d|,)$/.test(r.hotkey ?? ''));
    expect(rows.toSorted((a, b) => a[0].localeCompare(b[0])), 'app.ts PAGES').toEqual(
      keyed.map((r) => [r.id, r.hotkey, r.path] as const).toSorted((a, b) => a[0].localeCompare(b[0])));
  });

  it('uses the current action names', async () => {
    await mount('&group=keys');
    expect(await screen.findByText('打开快速输入')).toBeTruthy();
    expect(document.querySelector('#set-hk_page_overview')?.textContent).toBe('⌘1每日简报');
    expect(document.querySelector('#set-hk_page_memory')?.textContent).toContain('⌘3');
    expect(document.querySelector('#set-hk_new')?.textContent).toBe('⌘N派发任务');
    expect(document.querySelector('#set-hk_esc')?.textContent).toBe('Esc返回主页');
    cleanup();
    // 屏幕识读's own key is set in its details on 功能.
    await mount('&item=hk_look', FeaturesPage);
    await waitFor(() => expect(document.querySelector('[data-row="hk_look"]')?.textContent).toContain('触发屏幕识读'));
  });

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
