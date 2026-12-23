import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireKernelModels, WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, type RuntimeView } from '../../src/pages/settings/ctx';
import { runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { KernelSteps } from '../../src/pages/settings/groups/KernelSteps';
import type { Native } from '../../src/pages/settings/native';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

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
  return (
    <SettingsHost native={native} runtime={view} recheckPerms={async () => 'denied'}>
      {children}
    </SettingsHost>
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
  it('saves a picked kernel, model and effort as that purpose’s route and keeps the others', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const chat = { backend: 'codex' as const, acp_agent: null, model: 'fast-model', effort: null };
    render(
      <Harness view={runtime({ chat: { ...chat, follows_main: false, ready: true, error: null } })}>
        <KernelGroup />
        <ApplyBar />
      </Harness>,
    );
    openSteps();
    await act(async () => {});
    await pick('主动判断的 AI 引擎', 'Claude Code');
    const input = screen.getByRole('textbox', { name: '主动判断的模型' });
    fireEvent.change(input, { target: { value: 'sonnet' } });
    await act(async () => fireEvent.blur(input));
    await pick('主动判断的强度', '高 High');
    await pick('记忆与日志的 AI 引擎', 'Goose');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', {
      routes: {
        chat,
        judge: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'high' },
        memory: { backend: 'acp', acp_agent: 'goose', model: null, effort: null },
      },
    }, undefined);
  });

  it('clears a purpose’s model and effort when its kernel changes, and puts the saved ones back on its saved kernel', async () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const chat = { backend: 'codex' as const, acp_agent: null, model: 'fast-model', effort: 'high' as const };
    render(
      <Harness view={runtime({ chat: { ...chat, follows_main: false, ready: true, error: null } })}>
        <KernelGroup />
        <ApplyBar />
      </Harness>,
    );
    openSteps();
    await act(async () => {});
    await pick('对话的 AI 引擎', 'Claude Code');
    expect((screen.getByRole('textbox', { name: '对话的模型' }) as HTMLInputElement).value).toBe('');
    await pick('对话的 AI 引擎', 'Codex');
    expect((screen.getByRole('textbox', { name: '对话的模型' }) as HTMLInputElement).value).toBe('fast-model');
    expect(screen.getByRole('button', { name: '对话的强度' }).textContent).toBe('高 High');
    expect(screen.queryByRole('region', { name: '未应用的改动' })).toBeNull();
    await pick('对话的 AI 引擎', 'Claude Code');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '应用' })));
    expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { routes: { chat: { backend: 'claude', acp_agent: null, model: null, effort: null } } }, undefined);
  });

  it('says why a purpose’s kernel lists no models, and reads them again when a route kernel changes', async () => {
    render(
      <Harness view={runtime({ judge: { backend: 'claude', acp_agent: null, model: null, effort: null, follows_main: false, ready: true, error: null } })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    await act(async () => {});
    const cell = screen.getByRole('textbox', { name: '主动判断的模型' }).closest('[role="gridcell"], td') as HTMLElement;
    expect(cell.textContent).toMatch(/未能获取模型列表：.+/);
    lists = MODELS;
    await pick('记忆与日志的 AI 引擎', 'Goose');
    expect(await openOptions('主动判断的模型')).toEqual(['引擎默认', 'Opus']);
  });

  it('drops a route set back to 跟随主内核', () => {
    const view = runtime({ chat: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'low', follows_main: false, ready: true, error: null } });
    expect(runtimeBody(view.wire, { route_chat: '' })).toEqual({ routes: {} });
    expect(runtimeBody(view.wire, { route_background: 'pi', route_background_effort: 'high' })).toEqual({
      routes: { chat: { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'low' }, background: { backend: 'pi', acp_agent: null, model: null, effort: 'high' } },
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
const ALL_EFFORTS = ['应用默认', '低 Low', '中 Medium', '高 High', '很高 xHigh', '最高 Max'];

describe('settings › 内核 › 模型列表', () => {
  it('keeps the model id field and every effort when the list fails', async () => {
    render(
      <Harness view={runtime()}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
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
    openSteps();
    await act(async () => {});
    expect(screen.getByRole('button', { name: '主会话强度' }).textContent).toBe('最高 Max');
    expect(await openOptions('主会话强度')).toEqual(['应用默认', '低 Low', '中 Medium', '最高 Max']);
    cleanup();
    render(
      <Harness view={runtimeView({ ...runtime().wire, model: 'gpt-old' })}>
        <KernelGroup />
      </Harness>,
    );
    openSteps();
    await act(async () => {});
    expect(screen.getByRole('button', { name: '主会话模型' }).textContent).toBe('gpt-old');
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
    openSteps();
    await act(async () => {});
    expect([...gets(request)].sort()).toEqual(['/character/models?kernel=acp&acp_agent=goose', '/character/models?kernel=claude', '/character/models?kernel=codex']);
    expect(screen.getByRole('button', { name: '对话的模型' }).textContent).toBe('GPT-6.2-Mini');
    expect(await openOptions('对话的强度')).toEqual(['应用默认', '低 Low', '中 Medium']);
    await choose('对话的强度', '低 Low');
    expect(await openOptions('主动判断的模型')).toEqual(['引擎默认', 'Opus']);
    await choose('主动判断的模型', 'Opus');
    expect(await openOptions('主动判断的强度')).toEqual(['应用默认', '低 Low', '高 High']);
    await choose('主动判断的强度', '高 High');
    // Goose lists no models: its row keeps the id field and every effort.
    expect((screen.getByRole('textbox', { name: '记忆与日志的模型' }) as HTMLInputElement).value).toBe('goose-model');
    expect(await openOptions('记忆与日志的强度')).toEqual(ALL_EFFORTS);
  });
});

describe('settings › 内核 › 步骤栏', () => {
  it('wraps a step value by whole parts, its bracketed model name in one piece with the │ after it, so no line splits the name or starts with │', () => {
    render(
      <SettingsHost>
        <KernelSteps cells={[{ id: 'model', state: 'done', value: '引擎默认（GPT-6.2-Sol） │ 应用默认' }]} onOpen={() => {}} anchor={(s) => s} />
      </SettingsHost>,
    );
    const value = document.querySelector('[role="listitem"] b')!;
    expect(value.textContent).toBe('引擎默认（GPT-6.2-Sol）\u00a0│ 应用默认');
    expect([...value.querySelectorAll('span')].map((s) => s.textContent)).toEqual(['（GPT-6.2-Sol）\u00a0│', '应用默认']);
  });
});
