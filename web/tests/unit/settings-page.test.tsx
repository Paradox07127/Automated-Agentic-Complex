import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { followSettings } from '../../src/data/accessReset';
import { DESK_TOPICS, seenKey } from '../../src/data/conversations';
import { FACTS_KEY } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { PageReads } from '../../src/features/fix';
import { FeaturesPage } from '../../src/pages/features/Page';
import { useSettingsModel } from '../../src/pages/settings/model';
import { SettingsPage } from '../../src/pages/settings/Page';
import { SettingsOverlays } from '../../src/pages/settings/SettingsOverlays';
import type { ConfirmSpec } from '../../src/shell/feedback';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

async function mount(search: string, flags = 'still=1&', component: () => ReactNode = SettingsPage, wire: (client: QueryClient) => void = () => {}) {
  window.location.hash = `#/settings?${search}`;
  await pluginsSaved();
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?${flags}${search}`] }) });
  const client = createQueryClient();
  wire(client);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  window.location.hash = '';
  delete window.agenticComplex;
});

describe('states and navigation', () => {
  /** The page under the shell's bars; `push` sends a runtime snapshot, `saved` says that settings changed outside the pages. */
  async function live(Page: () => ReactNode, search: string, over: (bridge: AgenticComplexBridge) => Partial<AgenticComplexBridge> = () => ({})) {
    const bridge = createFakeBridge({ surface: 'main' });
    const snap = await bridge.app.runtime();
    let last = snap;
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    let saved!: () => void;
    window.agenticComplex = { ...bridge, app: { ...bridge.app, onRuntime: (cb) => (heard.add(cb), cb(last), () => void heard.delete(cb)) }, ...over(bridge) };
    await mount(search, 'still=1&', () => <PageReads><Page /></PageReads>, (client) => followSettings(client, (cb) => ((saved = () => cb({ ids: [] })), () => {})));
    return { snap, push: (now: Partial<RuntimeSnapshot>) => act(async () => (last = { ...snap, ...now }, heard.forEach((cb) => cb(last)))), saved: () => act(async () => saved()) };
  }
  const times = (text: string) => screen.queryAllByText(new RegExp(text)).filter((el) => !el.closest('[hidden]')).length;

  it('tells once, in 设置 and on the voice card, that config.json broke while the app runs, and nothing of it once it loads', async () => {
    for (const [Page, search] of [[SettingsPage, '&group=privacy'], [FeaturesPage, '&item=plugins.voice']] as const) {
      let broken = true;
      const refuse = <T,>(read: () => Promise<T>) => () => (broken ? Promise.reject({ code: 'config_unreadable', detail: 'config.json' }) : read());
      const { push, saved } = await live(Page, search, (b) => ({ settings: { ...b.settings, read: refuse(b.settings.read) }, services: { ...b.services, read: refuse(b.services.read) } }));
      await push({ config_broke: 'JSON 无效' });
      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
      expect(screen.getByRole('alert').textContent).toContain('配置文件读取失败');
      if (Page === SettingsPage) expect(screen.getByRole('switch', { name: '发送前脱敏敏感信息' }).getAttribute('aria-disabled')).toBe('true');
      broken = false;
      await push({});
      await saved();
      await waitFor(() => expect(screen.queryAllByRole('alert')).toEqual([]));
      // The voice card's services are read again.
      await waitFor(() => expect(document.querySelector('[data-stub="Region"][data-state="failed"]')).toBeNull());
      cleanup();
    }
  });

  it('says that the background service did not come back once, and not at all when config.json kept it from starting', async () => {
    for (const [Page, search] of [[SettingsPage, '&group=kernel'], [SettingsPage, '&group=privacy'], [FeaturesPage, '']] as const) {
      const { snap, push } = await live(Page, search);
      const agentd = (state: 'stopped' | 'failed') => ({ agentd_connection: 'offline' as const, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state, pid: null } } });
      await push(agentd('failed'));
      await waitFor(() => expect(times('后台服务没有恢复')).toBe(1));
      await push({ ...agentd('stopped'), config_error: 'JSON 无效' });
      expect(times('后台服务没有恢复')).toBe(0);
      expect(times('配置文件读取失败')).toBe(1);
      cleanup();
    }
  });

  it('a link to the model of Pi lands on the model of the engine in use', async () => {
    const landed: string[] = [];
    Element.prototype.scrollIntoView = function () { landed.push(this.id); };
    try {
      await mount('&group=kernel&item=chatModel');
      await waitFor(() => expect(landed).toContain('set-mainModel'));
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('lands on its own row while the page that leaves still shows one of the same name', async () => {
    const leaving = document.body.appendChild(Object.assign(document.createElement('div'), { innerHTML: '<div data-page-exit="features"><p id="set-hk_page_home"></p></div>' }));
    const landed: Element[] = [];
    Element.prototype.scrollIntoView = function () { landed.push(this); };
    document.body.prepend(leaving);
    try {
      await mount('&group=keys&item=hk_page_home');
      await waitFor(() => expect(landed.length).toBeGreaterThan(0));
      expect(landed.filter((el) => leaving.contains(el))).toEqual([]);
    } finally {
      leaving.remove();
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('opens the fold of the row a link names each time, at full height before it scrolls to that row', async () => {
    const router = await mount('&group=keys', '');
    const fold = await screen.findByRole('button', { name: /^主窗口内/ });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const landed: (string | null)[] = [];
    Element.prototype.scrollIntoView = function () {
      landed.push(`${this.id} ${this.closest('[data-at-once]') ? 'open' : 'opening'}`);
    };
    try {
      for (let i = 0; i < 2; i++) {
        await act(async () => void router.history.push('/?group=keys&item=hk_page_home'));
        await act(() => vi.advanceTimersByTimeAsync(2000));
        expect(landed.splice(0)).toContain('set-hk_page_home open');
        fireEvent.click(fold);
        expect(document.getElementById('set-hk_page_home')).toBeNull();
      }
    } finally {
      vi.useRealTimers();
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('opens the fold of the row a link names also when the settings take longer to read than its highlight lasts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const fake = createFakeBridge({ surface: 'main' });
      let read!: () => void;
      const late = new Promise<void>((r) => (read = r));
      window.agenticComplex = { ...fake, settings: { ...fake.settings, read: () => late.then(() => fake.settings.read()) } };
      await mount('&group=keys&item=hk_page_home', '');
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(document.getElementById('set-hk_page_home')).toBeNull();
      await act(async () => read());
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(document.getElementById('set-hk_page_home')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a confirm open while its action runs, and its end closes only that confirm', async () => {
    let finish!: () => void;
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, settings: { ...fake.settings, wipeLocalData: () => new Promise<void>((r) => (finish = r)) } };
    let qc!: QueryClient;
    await mount('&group=privacy', 'still=1&', SettingsPage, (client) => { qc = client; });
    qc.setQueryData(DESK_TOPICS, [{ title: 'old topic' }]);
    localStorage.setItem(seenKey('a'), '{"topic":4}');
    let late!: (value: string) => void;
    const facts = qc.prefetchQuery({ queryKey: FACTS_KEY, queryFn: () => new Promise<string>((r) => { late = r; }) });
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '删除全部' })));
    const paper = () => screen.queryByRole('alertdialog');
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '删除全部' })));
    expect(within(paper()!).getByRole('button', { name: '删除全部' }).getAttribute('aria-busy')).toBe('true');
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    await act(async () => void fireEvent.mouseDown(document.querySelector('[data-stub="Dialog"]')!));
    await act(async () => fireEvent.click(within(paper()!).getByRole('button', { name: '取消' })));
    expect(paper()?.textContent).toContain('删除所有本地数据？');
    await act(async () => finish());
    expect(paper()).toBeNull();
    late('old memory');
    await facts;
    // A search reopened at once must not show old topics or an older read that only just arrived.
    expect([qc.getQueryData(DESK_TOPICS), qc.getQueryData(FACTS_KEY)]).toEqual([undefined, undefined]);
    expect(localStorage.getItem(seenKey('a'))).toBeNull();
  });

  it('closes a confirm whose action failed, says why, and leaves the page usable', async () => {
    const spec: ConfirmSpec = { title: '移除？', confirmLabel: '移除', onConfirm: () => Promise.reject({ code: 'failed' }) };
    function Host() {
      const model = useSettingsModel({});
      return (
        <>
          <button type="button" onClick={() => model.ask(spec)}>打开</button>
          <SettingsOverlays model={model} />
          <ToastHost />
        </>
      );
    }
    render(<QueryClientProvider client={createQueryClient()}><Host /></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    expect(document.activeElement?.textContent).toContain('取消');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '移除' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('未能完成「移除」');
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    expect(screen.getByRole('dialog', { name: '移除？' })).toBeTruthy();
  });
});
