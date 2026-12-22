// 功能's list cards and canvas details: a model-billed plug-in spends the user's own account and quota while the AI engine runs
// on an existing sign-in, and is billed by usage under an API key; the voice card asks for the built-in engine's absent base
// model with its size and downloads it as 设置's 语音模型 row does.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireVoiceBaseModel } from '../../src/domain/wire';
import { FeaturesPage } from '../../src/pages/features/Page';
import { setRunningPlugins, type PluginState } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

configure({ asyncUtilTimeout: 3000 });

const READY: WireVoiceBaseModel = {
  state: 'ready', fraction: 1, bytes_done: 1_200_000_000, bytes_total: 1_200_000_000, reason: null, version: 'gsv-v5-9bee803', variant: 'v5turbo', in_use: false, old: [],
};
const ABSENT: WireVoiceBaseModel = { ...READY, state: 'absent', fraction: null, bytes_done: null };

/** The base model agentd holds; a retry starts its download as speech.py's route does. */
let base: WireVoiceBaseModel | null;
let retries: number;
/** The AI engine's sign-in `/character/runtime` reports, over the fake bridge's (Codex on its own login). */
let auth: string | null;
let runtimeReads: number;

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  base = null;
  retries = 0;
  auth = null;
  runtimeReads = 0;
  const agentd = window.agenticComplex.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (path.startsWith('/character/runtime'))
      return real(method as 'GET', path, body).then((r) => {
        runtimeReads += 1;
        return auth ? { ...r, body: { ...(r.body as object), auth_source: auth } } : r;
      });
    if (!base || !path.startsWith('/voice/base')) return real(method as 'GET', path, body);
    if (path === '/voice/base/retry') {
      retries += 1;
      base = { ...base, state: 'downloading', fraction: 0.05, bytes_done: 60_000_000 };
    }
    return Promise.resolve({ status: 200, body: base });
  }) as AgenticComplexBridge['agentd']['request']);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

async function mount(search: string) {
  await pluginsSaved();
  setRunningPlugins(Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as PluginState);
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const card = (id: string) => document.querySelector(`[data-row="plugins.${id}"]`) as HTMLElement | null;

describe('a model-billed plug-in', () => {
  it('spends the own account and quota under the kernel sign-in, on its card and in its details', async () => {
    await mount('');
    await waitFor(() => expect(within(card('screen_reading')!).getByText('用你自己的账号和额度')).toBeTruthy());
    expect(within(card('light_ai')!).getByText('用你自己的账号和额度')).toBeTruthy();
    expect(within(card('computer_use')!).queryByText('用你自己的账号和额度')).toBeNull();
    cleanup();
    await mount('&item=plugins.screen_reading');
    await waitFor(() => expect(screen.getByRole('complementary').textContent).toContain('用你自己的账号和额度'));
  });

  it('is billed by usage under an API key, on its card and in its details', async () => {
    auth = 'api_key';
    await mount('');
    await waitFor(() => expect(runtimeReads).toBeGreaterThan(0));
    await act(async () => undefined);
    await waitFor(() => expect(within(card('screen_reading')!).getByText('按模型用量计费')).toBeTruthy());
    expect(within(card('light_ai')!).queryByText('用你自己的账号和额度')).toBeNull();
    cleanup();
    await mount('&item=plugins.screen_reading');
    await waitFor(() => expect(screen.getByRole('complementary').textContent).toContain('按模型用量计费'));
  });
});

describe('the voice card under the built-in engine', () => {
  beforeEach(() => window.agenticComplex!.settings.save({ voiceProvider: 'gsv_cpp' }));

  it('asks for the absent base model with its size and downloads it through the base model retry', async () => {
    base = ABSENT;
    await mount('');
    await waitFor(() => expect(card('voice')?.textContent).toContain('1.2 GB'));
    await act(async () => void fireEvent.click(within(card('voice')!).getByRole('button', { name: /^下载/ })));
    expect(retries).toBe(1);
    await waitFor(() => expect(within(card('voice')!).getByText('声音模型下载中 5%')).toBeTruthy());
    expect(within(card('voice')!).queryByText(/要先下载声音模型/)).toBeNull();
    expect(within(card('voice')!).getByRole('button', { name: /细项/ })).toBeTruthy();
  });

  it('says nothing of the base model once it is ready', async () => {
    base = READY;
    await mount('');
    await waitFor(() => expect(card('voice')).not.toBeNull());
    await waitFor(() => expect(within(card('voice')!).getByRole('button', { name: /细项/ })).toBeTruthy());
    expect(card('voice')!.textContent).not.toMatch(/声音模型/);
  });

  it('marks the card as needing a fix when agentd finds the engine down, though no service of its own is missing', async () => {
    base = READY;
    const request = window.agenticComplex!.agentd.request;
    const before = vi.mocked(request).getMockImplementation()!;
    vi.mocked(request).mockImplementation(((method: string, path: string, body?: unknown) =>
      before(method as 'GET', path, body).then((r) => {
        if (path !== '/plugins') return r;
        const table = r.body as { plugins: Array<{ id: string; state: string; services: Record<string, { state: string; reason: string | null }> }> };
        return { ...r, body: { ...table, plugins: table.plugins.map((p) => (p.id === 'voice' ? { ...p, state: 'missing_service', services: Object.fromEntries(Object.keys(p.services).map((s) => [s, { state: 'unused', reason: null }])) } : p)) } };
      })) as AgenticComplexBridge['agentd']['request']);
    await mount('');
    const fact = await waitFor(() => within(card('voice')!).getByRole('button', { name: '服务未连接' }));
    expect(fact.getAttribute('data-tone')).toBe('need');
  });

  it('says the base model download failed and retries it from the card', async () => {
    base = { ...ABSENT, state: 'failed' };
    await mount('');
    const fact = await waitFor(() => within(card('voice')!).getByRole('button', { name: /声音模型没下载成功/ }));
    expect(fact.getAttribute('data-tone')).toBe('need');
    await act(async () => void fireEvent.click(fact));
    expect(retries).toBe(1);
  });
});
