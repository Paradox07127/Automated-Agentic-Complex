import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { DIAG_STATE } from '../../src/mock/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { HookRows } from '../../src/pages/settings/groups/Hooks';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { SeeGroup } from '../../src/pages/settings/groups/See';
import { searchSettings } from '../../src/pages/settings/registry';
import { useSettingsData } from '../../src/pages/settings/useSettingsData';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const client = () => createQueryClient();

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe("the settings page's diag stream", () => {
  it('keeps a pushed state over an older GET /diag/state that lands after it', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    let push!: (e: { event: string; data: string }) => void;
    vi.spyOn(bridge.diag, 'subscribe').mockImplementation((onEvent) => {
      push = onEvent as typeof push;
      return () => {};
    });
    let land!: () => void;
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b) =>
      m === 'GET' && p === '/diag/state' ? new Promise((res) => (land = () => res({ status: 200, body: { ...DIAG_STATE, rev: 'old' } } as never))) : real(m, p, b));
    window.agenticComplex = bridge;
    const qc = client();
    renderHook(() => useSettingsData(null), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
    await waitFor(() => expect(land).toBeTypeOf('function'));
    act(() => push({ event: 'state', data: JSON.stringify({ ...DIAG_STATE, rev: 'new', seq: 7 }) }));
    await act(async () => land());
    expect(qc.getQueryData(DIAG_STATE_KEY)).toEqual({ ...DIAG_STATE, rev: 'new' });
  });

  it('draws the page again for a pushed state only when a block it reads has changed', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    let push!: (e: { event: string; data: string }) => void;
    vi.spyOn(bridge.diag, 'subscribe').mockImplementation((onEvent) => {
      push = onEvent as typeof push;
      return () => {};
    });
    window.agenticComplex = bridge;
    const qc = client();
    let renders = 0;
    const r = renderHook(
      () => {
        renders += 1;
        return useSettingsData(null);
      },
      { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> },
    );
    // The query's observers hear of a change on a timer.
    const settle = () => act(() => new Promise((done) => setTimeout(done, 10)));
    const state = (more: object) => ({ event: 'state', data: JSON.stringify({ ...DIAG_STATE, ...more }) });
    await waitFor(() => expect(r.result.current.diag.isSuccess).toBe(true));
    await act(async () => push(state({ sessions: { n: 1 } })));
    await settle();
    const view = r.result.current.view;
    const before = renders;
    await act(async () => push(state({ sessions: { n: 2 } })));
    await settle();
    expect(renders).toBe(before);
    expect(r.result.current.view).toBe(view);
    await act(async () => push(state({ sessions: { n: 2 }, hooks: { claude: { installed: false, last_at: null } } })));
    await settle();
    expect(r.result.current.view.hooks).toEqual({ claude: { installed: false, last_at: null } });
  });

  it('names each block a failed GET /diag/state left unread and why, where the rows drew a blank or —', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    vi.spyOn(bridge.diag, 'subscribe').mockReturnValue(() => {});
    const real = bridge.agentd.request.bind(bridge.agentd);
    // agentd's answer to a handler that raised (api/handler.py).
    const fault = { error: 'internal_error', route: 'GET /diag/state' };
    vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b) => (m === 'GET' && p === '/diag/state' ? Promise.resolve({ status: 500, body: fault } as never) : real(m, p, b)));
    window.agenticComplex = bridge;
    const qc = client();
    const r = renderHook(() => useSettingsData(null), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
    await waitFor(() => expect(r.result.current.diag.isError).toBe(true));
    render(
      <SettingsHost native={await demoNative(null)} runtime={runtimeView(WIRE_RUNTIME)} diag={r.result.current.view}>
        <HookRows />
        <KernelGroup />
        <SeeGroup />
        <FeatureRows />
      </SettingsHost>,
    );
    const reason = '后台服务处理出错（500）';
    expect(document.querySelector('[data-row="hooks"]')!.textContent).toContain(`没读到审批 hook 状态：${reason}。稍后重新打开本页再试。`);
    expect(within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getByText(`没读到今日用量：${reason}。稍后重新打开本页再试。`)).toBeTruthy();
    for (const id of ['capUsd', 'capTokens']) expect(document.querySelector(`[data-row="${id}"]`)!.textContent).toContain(`没读到今日用量：${reason}`);
    expect(screen.getByRole('region', { name: '外发总览' }).textContent).toContain(`没读到今日截图数：${reason}`);
    for (const id of ['shot', 'bgshot']) {
      expect(within(document.querySelector<HTMLElement>(`[data-row="${id}"]`)!).getByRole('tooltip', { hidden: true }).textContent).toContain(`没读到今日截图数：${reason}`);
    }
    expect(document.body.textContent).not.toContain('GET /diag/state');
  });
});

describe("the settings page's ChatGPT sign-in", () => {
  it('reads the model settings again while the browser sign-in is open', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const real = bridge.agentd.request.bind(bridge.agentd);
      const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => {
        const r = await real(m, p, b);
        if (m !== 'GET' || p !== '/model/settings') return r;
        const body = r.body as WireModelSettings;
        return { ...r, body: { ...body, chatgpt: { ...body.chatgpt, pending: true } } } as never;
      });
      window.agenticComplex = bridge;
      const qc = client();
      renderHook(() => useSettingsData(null), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
      const reads = () => request.mock.calls.filter((c) => c[0] === 'GET' && c[1] === '/model/settings').length;
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(reads()).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(reads()).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('点击角色 row', () => {
  it('defaults to interaction and saves either choice without a restart', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = fake;
    render(
      <QueryClientProvider client={client()}>
        <SettingsCtx.Provider value={{ item: null } as unknown as SettingsCtxValue}>
          <CharGroup tab="behavior" />
        </SettingsCtx.Provider>
      </QueryClientProvider>,
    );
    const seg = await screen.findByRole('radiogroup', { name: '点击角色' });
    const radios = within(seg).getAllByRole('radio');
    expect(radios.map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['角色互动', 'true'],
      ['打开快速输入', 'false'],
    ]);
    for (const [label, value] of [['打开快速输入', 'quick_input'], ['角色互动', 'interact']] as const) {
      const radio = within(seg).getByRole('radio', { name: label });
      fireEvent.click(radio);
      await waitFor(async () => expect((await fake.settings.read()).saved.avatar_click).toBe(value));
      await waitFor(() => expect(radio.getAttribute('aria-checked')).toBe('true'));
    }
    const row = (await fake.settings.schema()).find((r) => r.id === 'avatar_click');
    expect(row).toMatchObject({ group: '@character', default: 'interact', restart: 'none' });
    expect(searchSettings('点击角色')).toEqual([expect.objectContaining({ id: 'avatar_click', group: 'behavior', section: '常用' })]);
    expect(searchSettings('快速输入').some((r) => r.id === 'avatar_click')).toBe(true);
  });
});

describe('画面 in the settings search', () => {
  it('finds each of its rows by the title it shows', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    render(
      <QueryClientProvider client={client()}>
        <SettingsCtx.Provider value={{ item: null } as unknown as SettingsCtxValue}>
          <CharGroup tab="render" />
        </SettingsCtx.Provider>
      </QueryClientProvider>,
    );
    await screen.findByText('镜头角度');
    const titles = [...document.querySelectorAll('[id^="set-"][id$="-title"]')].map((el) => [el.id.slice(4, -6), el.textContent ?? ''] as const);
    expect(titles.map(([id]) => id)).toEqual(expect.arrayContaining(['look-scale', 'render-load', 'rnd.yaw', 'rnd.lightYaw']));
    expect(titles.filter(([id, title]) => !searchSettings(title).some((r) => r.id === id))).toEqual([]);
  });
});
