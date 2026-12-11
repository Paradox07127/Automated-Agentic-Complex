import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireKernelModels, WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, SettingsCtx, type RuntimeView, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { effortOptions, modelOptions, ROUTES, runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { useSettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import { useKernelActions } from '../../src/pages/settings/useKernelActions';
import { getPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const AGENTS = {
  agents: [
    { id: 'claude-acp', name: 'Claude Agent', version: '0.5.0', source: 'local', command: ['/usr/local/bin/claude-agent-acp'], probe: null, native_backend: 'claude' },
    { id: 'goose', name: 'Goose', version: null, source: 'local', command: ['/usr/local/bin/goose', 'acp'], probe: null, native_backend: null },
    { id: 'gemini', name: 'Gemini CLI', version: '0.9.0', source: 'npx', command: ['npx', '@google/gemini-cli'], probe: null, native_backend: null },
  ],
  npx: true,
  uvx: false,
};

const runtime = (routes: Partial<WireRuntimePublic['routes']> = {}): RuntimeView =>
  runtimeView({
    ...WIRE_RUNTIME,
    routes: { ...WIRE_RUNTIME.routes, ...routes },
    available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }, { id: 'acp', title: 'ACP', available: true, reason: null }],
  });

let native: Native;

function Harness({ children, view }: { children: ReactNode; view: RuntimeView }) {
  const model = useSettingsModel({}, { native, runtime: view.wire });
  const ctx: SettingsCtxValue = {
    model,
    ro: false,
    agentdOff: false,
    hl: null,
    demo: null,
    item: null,
    caps: window.agenticComplex!.capabilities,
    native,
    runtime: view,
    runtimeChecking: false,
    recheckRuntime: async () => view,
    models: null,
    diag: diagView(null),
    blacklist: null,
    scopes: [],
    reload: () => {},
    perms: PERMISSIONS,
    recheckPerms: async () => 'denied',
    goRow: () => {},
    goPage: () => {},
  };
  return (
    <SettingsCtx.Provider value={ctx}>
      {children}
      {model.toast && <output data-testid="toast">{model.toast.message}</output>}
    </SettingsCtx.Provider>
  );
}

const MODELS: Record<string, WireKernelModels> = {
  codex: {
    kernel: 'codex',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low', default: true },
      { id: 'gpt-6.2-mini', name: 'GPT-6.2-Mini', efforts: ['low', 'medium'], default_effort: 'medium', default: false },
      { id: 'gpt-plain', name: 'GPT Plain', efforts: [], default_effort: null, default: false },
    ],
    listed_at: 1796000000,
  },
  claude: {
    kernel: 'claude',
    models: [{ id: 'opus', name: 'Opus', efforts: ['low', 'high'], default_effort: null, default: false }],
    listed_at: 1796000000,
  },
};

/** What GET /character/models lists per kernel; a kernel not in it fails as agentd does. Empty unless a test sets it. */
let lists: Record<string, WireKernelModels> = {};

const pick = async (label: string, option: string) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
  await act(async () => fireEvent.click(within(screen.getByRole('listbox', { name: label })).getByRole('option', { name: option })));
};

beforeEach(async () => {
  lists = {};
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [
      { method: 'GET', path: '/character/acp/agents', handler: () => ({ status: 200, body: AGENTS }) },
      {
        method: 'GET',
        path: '/character/models',
        handler: ({ query }) => {
          const r = lists[query.get('kernel') ?? ''];
          return r ? { status: 200, body: r } : { status: 503, body: { error: 'models_unavailable' } };
        },
      },
      { method: 'PUT', path: '/character/runtime', handler: ({ body }) => ({ status: 200, body }) },
    ],
  });
  native = await demoNative(null);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('settings › 角色内核 › 按用途指定', () => {
  it('lists every purpose on 跟随主内核 with its model and effort taken from the main kernel', async () => {
    render(
      <Harness view={runtime()}>
        <KernelGroup />
      </Harness>,
    );
    const grid = screen.getByRole('grid', { name: '按用途指定' });
    const rows = within(grid).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelector('td')?.textContent)).toEqual(['对话', '后台任务', '主动判断', '屏幕理解', '记忆与日志', '电脑操作']);
    expect(rows).toHaveLength(ROUTES.length);
    for (const [i, r] of rows.entries()) {
      const name = r.querySelector('td')?.textContent;
      expect(within(r).getByRole('button', { name: `${name}的内核` }).textContent).toBe('跟随主内核');
      expect(within(r).queryByRole('textbox', { name: `${name}的模型` }), String(i)).toBeNull();
      expect(within(r).queryByRole('button', { name: `${name}的强度` })).toBeNull();
      // 对话, 后台任务 and 电脑操作 take the main effort; the others keep their own app default.
      const own = name === '主动判断' || name === '屏幕理解' || name === '记忆与日志';
      expect(within(r).getAllByText('同主内核'), String(name)).toHaveLength(own ? 1 : 2);
      expect(within(r).queryAllByText('应用默认'), String(name)).toHaveLength(own ? 1 : 0);
    }
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '主动判断的内核' })));
    const options = within(screen.getByRole('listbox', { name: '主动判断的内核' })).getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['跟随主内核', 'Codex', 'Pi', 'Claude Code', 'Goose']);
  });

  it('shows a saved route as its kernel, model and effort', () => {
    render(
      <Harness
        view={runtime({
          chat: { backend: 'codex', acp_agent: null, model: 'fast-model', effort: 'high', follows_main: false, ready: true, error: null },
          memory: { backend: 'acp', acp_agent: 'goose', model: null, effort: null, follows_main: false, ready: false, error: 'acp_auth_required' },
        })}
      >
        <KernelGroup />
      </Harness>,
    );
    expect(screen.getByRole('button', { name: '对话的内核' }).textContent).toBe('Codex');
    expect((screen.getByRole('textbox', { name: '对话的模型' }) as HTMLInputElement).value).toBe('fast-model');
    expect(screen.getByRole('button', { name: '对话的强度' }).textContent).toBe('高');
    expect(screen.getByRole('button', { name: '记忆与日志的内核' }).textContent).toBe('goose');
  });

  it('saves a picked kernel, model and effort as that purpose’s route and keeps the others', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const chat = { backend: 'codex' as const, acp_agent: null, model: 'fast-model', effort: null };
    render(
      <Harness view={runtime({ chat: { ...chat, follows_main: false, ready: true, error: null } })}>
        <KernelGroup />
        <ApplyBar />
      </Harness>,
    );
    await act(async () => {});
    await pick('主动判断的内核', 'Claude Code');
    const input = screen.getByRole('textbox', { name: '主动判断的模型' });
    fireEvent.change(input, { target: { value: 'sonnet' } });
    await act(async () => fireEvent.blur(input));
    await pick('主动判断的强度', '高');
    await pick('记忆与日志的内核', 'Goose');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', {
      routes: {
        chat,
        judge: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'high' },
        memory: { backend: 'acp', acp_agent: 'goose', model: null, effort: null },
      },
    });
  });

  it('shows Pi its 服务提供方 and routes with light_ai on and harness_bridge off', () => {
    pluginsOn('light_ai');
    expect(getPlugins().harness_bridge).toBe(false);
    render(
      <Harness view={runtimeView({ ...runtime().wire, backend: 'pi' })}>
        <KernelGroup />
      </Harness>,
    );
    expect(document.querySelector('[data-row="provider"]')).not.toBeNull();
    expect(document.querySelector('[data-row="routes"]')).not.toBeNull();
  });

  it('says so when the kernel card’s 复制 or 在终端运行 fails', async () => {
    vi.spyOn(window.agenticComplex!.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    vi.spyOn(window.agenticComplex!.open, 'runInTerminal').mockRejectedValue(new Error('no reply'));
    let k!: ReturnType<typeof useKernelActions>;
    function Grab() {
      k = useKernelActions();
      return null;
    }
    render(
      <Harness view={runtime()}>
        <Grab />
      </Harness>,
    );
    await act(async () => k.onCopy('codex login'));
    expect(screen.getByTestId('toast').textContent).toBe('没能完成「复制」');
    await act(async () => k.onRunInTerminal('codex login'));
    expect(screen.getByTestId('toast').textContent).toBe('没能完成「在终端运行」');
  });

  it('drops a route set back to 跟随主内核', () => {
    const view = runtime({ chat: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'low', follows_main: false, ready: true, error: null } });
    expect(runtimeBody(view.wire, { route_chat: '' })).toEqual({ routes: {} });
    expect(runtimeBody(view.wire, { route_background: 'pi', route_background_effort: 'inherit' })).toEqual({
      routes: { chat: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'low' }, background: { backend: 'pi', acp_agent: null, model: null, effort: 'inherit' } },
    });
    expect(runtimeBody(view.wire, { maxCost: 2 })).toEqual({ max_budget_usd: 2 });
  });
});

/** Opens a select and reads its options; the list stays open for the next click. */
const openOptions = async (label: string) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
  return within(screen.getByRole('listbox', { name: label })).getAllByRole('option').map((o) => o.textContent);
};
const choose = async (label: string, option: string) =>
  act(async () => fireEvent.click(within(screen.getByRole('listbox', { name: label })).getByRole('option', { name: option })));
const gets = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === 'GET' && String(c[1]).startsWith('/character/models')).map((c) => c[1]);
const ALL_EFFORTS = ['应用默认', '沿用内核配置', '低', '中', '高', '很高', '最高'];

describe('settings › 内核 › 模型列表', () => {
  it('builds the model options from the kernel’s reply, naming the default model on the blank one and keeping a saved id', () => {
    const m = MODELS.codex!.models;
    expect(modelOptions(m, '')).toEqual([
      { value: '', label: '内核默认（GPT-6.2-Sol）' },
      { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
      { value: 'gpt-6.2-mini', label: 'GPT-6.2-Mini' },
      { value: 'gpt-plain', label: 'GPT Plain' },
    ]);
    expect(modelOptions(MODELS.claude!.models, '')[0]).toEqual({ value: '', label: '内核默认' });
    expect(modelOptions(m, 'gpt-6.2-mini')).toHaveLength(4);
    expect(modelOptions(m, 'gpt-old').at(-1)).toEqual({ value: 'gpt-old', label: 'gpt-old' });
  });

  it('offers the picked model’s efforts, the default model’s for a blank one, and keeps a saved effort', () => {
    const m = MODELS.codex!.models;
    const labels = (model: string, saved: string) => effortOptions(m, model, saved).map((o) => o.label);
    expect(labels('', '')).toEqual(ALL_EFFORTS);
    expect(labels('gpt-6.2-mini', '')).toEqual(['应用默认', '沿用内核配置', '低', '中']);
    expect(labels('gpt-plain', '')).toEqual(['应用默认', '沿用内核配置']);
    expect(labels('gpt-6.2-mini', 'max')).toEqual(['应用默认', '沿用内核配置', '低', '中', '最高']);
    expect(effortOptions(null, '', '').map((o) => o.value)).toEqual(['', 'inherit', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('sends the main effort to the runtime, 应用默认 as null', () => {
    const view = runtimeView({ ...WIRE_RUNTIME, effort: 'high' });
    expect(runtimeBody(view.wire, { mainEffort: '' })).toEqual({ effort: null });
    expect(runtimeBody(view.wire, { mainEffort: 'max' })).toEqual({ effort: 'max' });
  });

  it('shows the model id field while the list loads, then the kernel’s models and their efforts, and applies both', async () => {
    lists = MODELS;
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness view={runtime()}>
        <KernelGroup />
        <ApplyBar />
      </Harness>,
    );
    expect(screen.getByRole('textbox', { name: '主会话模型' })).toBeTruthy();
    await act(async () => {});
    expect(gets(request)).toEqual(['/character/models?kernel=codex']);
    expect(screen.queryByRole('textbox', { name: '主会话模型' })).toBeNull();
    expect(screen.getByRole('button', { name: '主会话模型' }).textContent).toBe('内核默认（GPT-6.2-Sol）');
    expect(screen.getByRole('button', { name: '主会话强度' }).textContent).toBe('应用默认');
    expect(await openOptions('主会话强度')).toEqual(ALL_EFFORTS);
    await choose('主会话强度', '很高');
    expect(await openOptions('主会话模型')).toEqual(['内核默认（GPT-6.2-Sol）', 'GPT-6.2-Sol', 'GPT-6.2-Mini', 'GPT Plain']);
    await choose('主会话模型', 'GPT-6.2-Mini');
    expect(await openOptions('主会话强度')).toEqual(['应用默认', '沿用内核配置', '低', '中', '很高']);
    await choose('主会话强度', '中');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { model: 'gpt-6.2-mini', effort: 'medium' });
  });

  it('keeps the model id field and every effort when the list fails', async () => {
    render(
      <Harness view={runtime()}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => {});
    expect(screen.getByRole('textbox', { name: '主会话模型' })).toBeTruthy();
    expect(await openOptions('主会话强度')).toEqual(ALL_EFFORTS);
  });

  it('keeps a saved model and effort the list does not offer', async () => {
    lists = MODELS;
    render(
      <Harness view={runtimeView({ ...runtime().wire, model: 'gpt-6.2-mini', effort: 'max' })}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => {});
    expect(screen.getByRole('button', { name: '主会话强度' }).textContent).toBe('最高');
    expect(await openOptions('主会话强度')).toEqual(['应用默认', '沿用内核配置', '低', '中', '最高']);
    cleanup();
    render(
      <Harness view={runtimeView({ ...runtime().wire, model: 'gpt-old' })}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => {});
    expect(screen.getByRole('button', { name: '主会话模型' }).textContent).toBe('gpt-old');
  });

  it('fetches the list again with refresh=1 and says how many it got', async () => {
    lists = MODELS;
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness view={runtime()}>
        <KernelGroup />
      </Harness>,
    );
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '刷新列表' })));
    expect(gets(request)).toEqual(['/character/models?kernel=codex', '/character/models?kernel=codex&refresh=1']);
    expect(screen.getByTestId('toast').textContent).toBe('已获取模型列表：3 个可用');
  });

  it('gives a row on its own kernel that kernel’s models and the picked model’s efforts, reading each kernel once', async () => {
    lists = MODELS;
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    render(
      <Harness
        view={runtime({
          chat: { backend: 'codex', acp_agent: null, model: 'gpt-6.2-mini', effort: 'medium', follows_main: false, ready: true, error: null },
          judge: { backend: 'claude', acp_agent: null, model: null, effort: null, follows_main: false, ready: true, error: null },
          memory: { backend: 'acp', acp_agent: 'goose', model: 'goose-model', effort: null, follows_main: false, ready: true, error: null },
        })}
      >
        <KernelGroup />
      </Harness>,
    );
    await act(async () => {});
    expect([...gets(request)].sort()).toEqual(['/character/models?kernel=acp&acp_agent=goose', '/character/models?kernel=claude', '/character/models?kernel=codex']);
    expect(screen.getByRole('button', { name: '对话的模型' }).textContent).toBe('GPT-6.2-Mini');
    expect(await openOptions('对话的强度')).toEqual(['应用默认', '沿用内核配置', '低', '中']);
    await choose('对话的强度', '低');
    expect(await openOptions('主动判断的模型')).toEqual(['内核默认', 'Opus']);
    await choose('主动判断的模型', 'Opus');
    expect(await openOptions('主动判断的强度')).toEqual(['应用默认', '沿用内核配置', '低', '高']);
    await choose('主动判断的强度', '高');
    // Goose lists no models: its row keeps the id field and every effort.
    expect((screen.getByRole('textbox', { name: '记忆与日志的模型' }) as HTMLInputElement).value).toBe('goose-model');
    expect(await openOptions('记忆与日志的强度')).toEqual(ALL_EFFORTS);
  });
});
