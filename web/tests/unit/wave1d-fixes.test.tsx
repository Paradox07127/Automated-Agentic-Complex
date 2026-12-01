import { useState, type ReactNode } from 'react';
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_REFUSED } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { FACTS_KEY, readMemory } from '../../src/data/memory';
import { createQueryClient } from '../../src/data/queryClient';
import { loadPending } from '../../src/data/tasksBase';
import { composeHealth } from '../../src/domain/adapt';
import { WIRE_DIAG_CONNECTIONS, PERMISSIONS } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { outcomeOfReceipt } from '../../src/features/approval/approvalView';
import { CharacterSettings } from '../../src/pages/character/CharacterSettings';
import { ChatGate } from '../../src/pages/chat/Gate';
import { renderWhy } from '../../src/pages/diag/renderWhy';
import { MemoryPage } from '../../src/pages/memory/Page';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { AboutGroup } from '../../src/pages/settings/groups/About';
import { ActGroup } from '../../src/pages/settings/groups/Act';
import { DataGroup } from '../../src/pages/settings/groups/Data';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { setDevMode } from '../../src/shell/devMode';
import { MotionTokenRow } from '../../src/pages/settings/groups/ServiceSecrets';
import { useSettingsModel } from '../../src/pages/settings/model';
import { REGISTRY } from '../../src/pages/settings/registry';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { HeaderSlotContext, type HeaderSlotValue } from '../../src/shell/headerSlot';
import { DEFAULT_PLUGINS, setPlugins } from '../../src/shell/plugins';
import { routeOff } from '../../src/shell/registry';
import { route as chatRoute } from '../../src/pages/chat/route';
import { QuickInput } from '../../src/surfaces/desktop/cmd/input/QuickInput';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

function mountWithRouter(node: ReactNode, initial = '/?still=1') {
  const root = createRootRoute({ component: () => <>{node}</> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [initial] }) });
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('Wave 1D gate placeholders and route gating', () => {
  it('ChatGate allows harness_bridge alone and fires zero agentd/feed calls when both light_ai and harness_bridge are off', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    const sub = vi.spyOn(bridge.feed, 'subscribe');
    window.agenticComplex = bridge;

    setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
    expect(routeOff(chatRoute, DEFAULT_PLUGINS)).toBeUndefined();
    expect(routeOff(chatRoute, { ...DEFAULT_PLUGINS, light_ai: false, harness_bridge: false })).toContain('AI 对话');
    expect(routeOff(chatRoute, { ...DEFAULT_PLUGINS, light_ai: false, harness_bridge: true })).toBeUndefined();

    mountWithRouter(<ChatGate />);
    expect(await screen.findByRole('status', { name: /AI 对话/ })).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(req).not.toHaveBeenCalled();
    expect(sub).not.toHaveBeenCalled();
    cleanup();

    setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': true });
    mountWithRouter(<ChatGate />);
    expect(await screen.findByRole('region', { name: '消息' })).toBeTruthy();
  });

  it('OverviewGate and TasksGate render static shells with zero agentd or feed calls when disabled', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    const sub = vi.spyOn(bridge.feed, 'subscribe');
    window.agenticComplex = bridge;

    mountWithRouter(<OverviewGate />);
    expect(await screen.findByRole('status', { name: '每日简报' })).toBeTruthy();
    cleanup();

    mountWithRouter(<TasksGate />);
    expect(await screen.findByRole('status', { name: '派发任务与定时任务' })).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(req).not.toHaveBeenCalled();
    expect(sub).not.toHaveBeenCalled();
  });

  it('MemoryPage gates archive reads on light_ai and hides header action button when offline or pipeline', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    window.agenticComplex = bridge;
    setPlugins({ 'plugins.light_ai': false });

    function Shell() {
      const [action, setAction] = useState<HTMLDivElement | null>(null);
      const slot: HeaderSlotValue = { setSub: () => {}, tabs: null, right: null, action, bottom: null };
      return (
        <HeaderSlotContext.Provider value={slot}>
          <div ref={setAction} data-testid="slot-action" />
          <MemoryPage />
        </HeaderSlotContext.Provider>
      );
    }

    mountWithRouter(<Shell />);
    expect(await screen.findByRole('status', { name: 'AI 对话' })).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(req.mock.calls.filter(([, p]) => p.startsWith('/memory') || p.startsWith('/summary/runs'))).toEqual([]);
    expect(screen.getByTestId('slot-action').childElementCount).toBe(0);
  });
});

describe('MemoryPage with AI 对话 off', () => {
  it('draws none of the facts it cached while on, and no 记录中', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const client = createQueryClient();
    const cached = await readMemory(Date.now());
    client.setQueryData(FACTS_KEY, cached);
    setPlugins({ 'plugins.light_ai': false, 'plugins.daily_brief': true });

    function Shell() {
      const [right, setRight] = useState<HTMLDivElement | null>(null);
      const [bottom, setBottom] = useState<HTMLDivElement | null>(null);
      const slot: HeaderSlotValue = { setSub: () => {}, tabs: null, right, action: null, bottom };
      return (
        <HeaderSlotContext.Provider value={slot}>
          <div ref={setRight} data-testid="slot-right" />
          <div ref={setBottom} data-testid="slot-bottom" />
          <MemoryPage />
        </HeaderSlotContext.Provider>
      );
    }
    const root = createRootRoute({ component: Shell });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('status', { name: 'AI 对话' })).toBeTruthy();
    const text = document.body.textContent ?? '';
    expect(cached.facts.filter((f) => text.includes(f.text))).toEqual([]);
    expect(screen.getByTestId('slot-right').textContent).not.toContain('记录中');
  });
});

describe('Wave 1D tasksBase, recovery locks, and settings', () => {
  it('loadPending skips /approvals and /agent/interactions when their plug-ins are off', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    window.agenticComplex = bridge;
    const p = await loadPending({ approvals: false, interactions: false });
    expect(p.approvals).toEqual([]);
    expect(p.questions).toEqual([]);
    expect(req).not.toHaveBeenCalled();
  });

  it('DataGroup keeps wipeLocalData on while agentdOff is true: the shell then runs agentd\'s offline reset', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const wipe = vi.spyOn(bridge.settings, 'wipeLocalData');
    window.agenticComplex = bridge;
    const native = await demoNative(null);
    function Host() {
      const model = useSettingsModel({}, { native });
      const ctx: SettingsCtxValue = {
        model, ro: false, agentdOff: true, hl: null, demo: null, item: null,
        caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
        recheckRuntime: async () => null, models: null, diag: diagView(null),
        blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
        recheckPerms: async () => 'granted', goRow: () => {}, goPage: () => {},
      };
      return (
        <SettingsCtx.Provider value={ctx}>
          <DataGroup />
          {model.confirm && (
            <button type="button" onClick={() => void model.confirm?.onConfirm()}>
              {model.confirm.confirmLabel}
            </button>
          )}
        </SettingsCtx.Provider>
      );
    }
    render(<Host />);
    const delAll = within(document.querySelector('[data-row="delall"]') as HTMLElement).getByRole('button', { name: '删除全部…' });
    expect(delAll.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => fireEvent.click(delAll));
    expect(wipe).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '删除全部' })));
    expect(wipe).toHaveBeenCalledTimes(1);
  });

  it('CharacterSettings allows editing config rows while offline and keeps 调整镜头 disabled', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const save = vi.spyOn(bridge.settings, 'save');
    window.agenticComplex = bridge;
    mountWithRouter(<CharacterSettings tab="render" offline onRestart={() => {}} avatar={false} onTab={() => {}} toast={() => {}} />);
    const adj = await screen.findByRole('button', { name: '调整镜头' });
    const sw = screen.getAllByRole('switch')[0]!;
    expect(adj.getAttribute('aria-disabled')).toBe('true');
    await act(async () => fireEvent.click(sw));
    expect(save).toHaveBeenCalled();
  });

  it('applyAll saves agentd before native and preserves notApplied warning toast', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const order: string[] = [];
    vi.spyOn(bridge.settings, 'save').mockImplementation(async () => {
      order.push('native');
      return { restart: 'none', notApplied: ['uiZoom'] };
    });
    const realReq = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => {
      if (m === 'PUT' && p === '/character/runtime') order.push('agentd');
      return realReq(m, p, b);
    });
    window.agenticComplex = bridge;
    const native = await demoNative(null);
    const runtime = (await realReq('GET', '/character/runtime')).body as never;
    let modelRef!: ReturnType<typeof useSettingsModel>;
    function Grab() {
      modelRef = useSettingsModel({ draft: { uiZoom: '1.1', maxCost: 5 } }, { native, runtime });
      return modelRef.toast ? <output data-testid="toast">{modelRef.toast.message}</output> : null;
    }
    render(<Grab />);
    await act(async () => void (await modelRef.applyAll()));
    expect(order).toEqual(['agentd', 'native']);
    expect(screen.getByTestId('toast').textContent).toContain('重启 Agentic Complex 后生效');
  });

  it('applyAll leaves the plug-in drafted with a kernel unsaved when agentd refuses the kernel', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const save = vi.spyOn(bridge.settings, 'save');
    const realReq = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) =>
      m === 'PUT' && p === '/character/runtime' ? ({ status: 409, body: { error: 'character_busy' }, error: { code: 'character_busy' } } as never) : realReq(m, p, b));
    window.agenticComplex = bridge;
    const native = await demoNative(null);
    const runtime = (await realReq('GET', '/character/runtime')).body as never;
    let modelRef!: ReturnType<typeof useSettingsModel>;
    function Grab() {
      modelRef = useSettingsModel({ draft: { kernel: 'codex', 'plugins.harness_bridge': true } }, { native, runtime });
      return null;
    }
    render(<Grab />);
    await act(async () => void (await modelRef.applyAll()));
    expect(save).not.toHaveBeenCalled();
    expect(modelRef.draft).toEqual({ kernel: 'codex', 'plugins.harness_bridge': true });
  });

  it('leaves the dotless web.settings entry kernel (a group) off the rows a plug-in owns', () => {
    expect(REGISTRY.find((r) => r.id === 'kernel')?.plugin).toBeUndefined();
  });

  it('AboutGroup keeps 重启后台服务 visible when running; ActGroup links to svc_motion; MotionTokenRow guards on motion_generation', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const realRequest = bridge.agentd.request.bind(bridge.agentd);
    let compatible = false;
    const req = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path === '/motion/settings') return { status: 200, body: { backend: 'generated', token_set: method === 'GET' } } as never;
      if (path === '/motion/test') return {
        status: 200, body: compatible ? { ok: true, total_ms: 1480, model: 'SOMA adapter' } : { ok: false, reason: 'http_401' },
      } as never;
      return realRequest(method, path, body);
    });
    window.agenticComplex = bridge;
    const native = await demoNative(null);
    const goRow = vi.fn();
    function Host({ children }: { children: ReactNode }) {
      const model = useSettingsModel({}, { native });
      const ctx: SettingsCtxValue = {
        model, ro: false, agentdOff: false, hl: null, demo: null, item: null,
        caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
        recheckRuntime: async () => null, models: null, diag: diagView({}),
        blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
        recheckPerms: async () => 'granted', goRow, goPage: () => {},
      };
      return <SettingsCtx.Provider value={ctx}>{children}</SettingsCtx.Provider>;
    }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Host>
          <AboutGroup />
          <ActGroup />
          <MotionTokenRow pending={false} />
        </Host>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('button', { name: '重启后台服务' })).toBeTruthy();
    expect(req.mock.calls.filter(([, p]) => p === '/motion/settings')).toEqual([]);
    act(() => pluginsOn('motion_generation'));
    fireEvent.click(await screen.findByRole('button', { name: '前往配置' }));
    expect(goRow).toHaveBeenCalledWith('svc_motion', 'services');
    const testConnection = screen.getByRole('button', { name: '测试连接' });
    await waitFor(() => expect((testConnection as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(testConnection);
    expect(await screen.findByText('令牌无效')).toBeTruthy();
    expect(req.mock.calls.filter(([, p]) => p === '/motion/test').map(([m, , b]) => [m, b])).toEqual([['POST', {}]]);
    compatible = true;
    fireEvent.click(testConnection);
    expect(await screen.findByText('通过 │ 生成延迟 1480 ms │ SOMA adapter')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '移除' }));
    await waitFor(() => expect(screen.getByLabelText('动作服务令牌')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('动作服务令牌'), { target: { value: ' draft ' } });
    fireEvent.click(testConnection);
    await waitFor(() => expect(req.mock.calls.filter(([, p]) => p === '/motion/test').at(-1)?.[2]).toEqual({ token: 'draft' }));
  });
});

describe('Wave 1D domain, approval, quickInput, and agentd bridge fixes', () => {
  it('refetchFailedWhenAgentdUp treats external agentd state as running', async () => {
    const client = createQueryClient();
    let push: (s: RuntimeSnapshot) => void = () => {};
    refetchFailedWhenAgentdUp(client, (cb) => ((push = cb), () => {}));
    let up = false;
    let reads = 0;
    const obs = new QueryObserver(client, {
      queryKey: ['brief', 'ext'],
      queryFn: () => {
        reads += 1;
        return up ? Promise.resolve('ok') : Promise.reject(new Error('down'));
      },
    });
    push({ processes: { agentd: { state: 'starting' } } } as unknown as RuntimeSnapshot);
    const off = obs.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 0));
    up = true;
    push({ processes: { agentd: { state: 'external' } } } as unknown as RuntimeSnapshot);
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(2);
    expect(obs.getCurrentResult().data).toBe('ok');
    off();
  });

  it('composeHealth preserves starting, backoff, failed, port_in_use, and external avatar states', () => {
    const diag = { connections: WIRE_DIAG_CONNECTIONS };
    expect(composeHealth('connected', null, { avatar: { state: 'starting', pid: null } }, diag).avatar.child).toBe('starting');
    expect(composeHealth('connected', null, { avatar: { state: 'external', pid: 99 } }, diag).avatar.child).toBe('external');
    expect(composeHealth('connected', null, { avatar: { state: 'portInUse', pid: null } }, diag).avatar.child).toBe('port_in_use');
    expect(composeHealth('connected', null, { avatar: { state: 'backoff(4)', pid: null } }, diag).avatar.child).toEqual({ backoff: 4 });
    expect(composeHealth('connected', null, { avatar: { state: 'failed(crash)', pid: null } }, diag).avatar.child).toBe('failed');
    expect(renderWhy(true, { child: 'external', fps: null })).not.toContain('角色进程未运行');
  });

  it('outcomeOfReceipt maps stale elsewhere and session approval receipts', () => {
    expect(outcomeOfReceipt('已在其他位置处理', 100)).toEqual({ kind: 'elsewhere', at: 100, text: '已在其他位置处理' });
    expect(outcomeOfReceipt('已批准（本会话同类操作）', 100)).toEqual({ kind: 'approved', at: 100 });
  });

  it('QuickInput onRecheck probes /character/runtime?refresh=1 before re-sending', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
    window.agenticComplex = bridge;

    render(<QuickInput role="她" autoFocus={false} look surface="quick_input" onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '试一下' } });
    await act(async () => void fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重试发送' })));
    await waitFor(() => expect(req.mock.calls.some(([, p]) => p.includes('/character/runtime?refresh=1'))).toBe(true));
  });

  it('BRIDGE_REFUSED includes invalid_files', () => {
    expect(BRIDGE_REFUSED.has('invalid_files')).toBe(true);
  });
});

describe('settings rows that follow live state', () => {
  async function host(children: ReactNode, setup: (b: ReturnType<typeof createFakeBridge>) => void = () => {}) {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    setup(bridge);
    window.agenticComplex = bridge;
    const native = await demoNative(null);
    function Host({ children: c }: { children: ReactNode }) {
      const model = useSettingsModel({}, { native });
      const ctx: SettingsCtxValue = {
        model, ro: false, agentdOff: false, hl: null, demo: null, item: null,
        caps: bridge.capabilities, native, runtime: null, runtimeChecking: false,
        recheckRuntime: async () => null, models: null, diag: diagView({}),
        blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
        recheckPerms: async () => 'granted', goRow: () => {}, goPage: () => {},
      };
      return <SettingsCtx.Provider value={ctx}>{c}</SettingsCtx.Provider>;
    }
    render(<Host>{children}</Host>);
  }

  it('lists ⌘N 派发任务 only while personal_agent is on', async () => {
    await host(<KeysGroup />);
    expect(document.querySelector('[data-row="hk_new"]')).toBeNull();
    cleanup();
    pluginsOn('personal_agent');
    await host(<KeysGroup />);
    expect(document.querySelector('[data-row="hk_new"]')).not.toBeNull();
  });

  it("About shows the restarted agentd's PID", async () => {
    setDevMode(true);
    let tell!: (s: RuntimeSnapshot) => void;
    await host(<AboutGroup />, (b) => {
      vi.spyOn(b.app, 'onRuntime').mockImplementation((cb) => ((tell = cb), () => {}));
      vi.spyOn(b.supervisor, 'state').mockResolvedValue({ agentd: { state: 'running', pid: 101 } } as never);
    });
    expect(await screen.findByText(/PID 101/)).toBeTruthy();
    act(() => tell({ processes: { agentd: { state: 'running', pid: 202 } } } as never));
    expect(screen.getByText(/PID 202/)).toBeTruthy();
    setDevMode(false);
  });
});
