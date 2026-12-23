import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

const CHAT = { backend: 'codex' as const, acp_agent: null, model: 'fast-model', effort: 'high' as const };
const WIRE: WireRuntimePublic = {
  ...WIRE_RUNTIME,
  routes: { ...WIRE_RUNTIME.routes, chat: { ...CHAT, follows_main: false, ready: true, error: null } },
  available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
};

const pick = async (label: string, option: string) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
  await act(async () => fireEvent.click(within(screen.getByRole('listbox', { name: label })).getByRole('option', { name: option })));
};

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [
      { method: 'GET', path: '/character/models', handler: () => ({ status: 503, body: { error: 'models_unavailable' } }) },
      { method: 'PUT', path: '/character/runtime', handler: ({ body }) => ({ status: 200, body: { ...WIRE, routes: { ...WIRE_RUNTIME.routes, ...(body as Pick<WireRuntimePublic, 'routes'>).routes } } }) },
    ],
  });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

it('saves one purpose’s kernel, model and effort, keeps the others, and sends no kernel a model picked for another', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  render(
    <SettingsHost native={await demoNative()} runtime={runtimeView(WIRE)}>
      <KernelGroup />
    </SettingsHost>,
  );
  openSteps();
  await act(async () => {});
  await pick('主动判断的 AI 引擎', 'Claude Code');
  const input = screen.getByRole('textbox', { name: '主动判断的模型' });
  fireEvent.change(input, { target: { value: 'sonnet' } });
  await act(async () => fireEvent.blur(input));
  await pick('主动判断的强度', '高 High');
  const judge = { backend: 'claude', acp_agent: null, model: 'sonnet', effort: 'high' };
  expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { routes: { chat: CHAT, judge } }, undefined);
  await pick('对话的 AI 引擎', 'Claude Code');
  expect((screen.getByRole('textbox', { name: '对话的模型' }) as HTMLInputElement).value).toBe('');
  // 撤销.
  await act(async () => fireEvent.click(screen.getByTestId('toast-action')));
  expect((screen.getByRole('textbox', { name: '对话的模型' }) as HTMLInputElement).value).toBe('fast-model');
});

it('drops a route set back to 跟随主内核', () => {
  expect(runtimeBody(WIRE, { route_chat: '' })).toEqual({ routes: {} });
});

it('stops Pi at ② while its provider has no key, and leads to the key row', async () => {
  const saved = (await window.agenticComplex!.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
  const models = { ...saved, provider: 'anthropic' as const, backends: { ...saved.backends, anthropic: { ...saved.backends.anthropic, has_key: false } } };
  const runtime = runtimeView({ ...WIRE_RUNTIME, backend: 'pi', provider: '', auth_source: 'api_key', ready: true, error: null } as WireRuntimePublic);
  const goRow = vi.fn();
  render(
    <SettingsHost native={await demoNative()} runtime={runtime} models={models} goRow={goRow}>
      <KernelGroup />
    </SettingsHost>,
  );
  const cells = within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getAllByRole('listitem');
  expect(cells.slice(0, 3).map((c) => within(c).getByText(/^(已完成|待完成|等待前置步骤)$/).textContent)).toEqual(['已完成', '待完成', '等待前置步骤']);
  await act(async () => void fireEvent.click(within(cells[1]!).getByRole('button', { name: '前往填写' })));
  expect(goRow).toHaveBeenCalledWith('apikey');
  expect(document.querySelector('[data-row="apikey"]')).not.toBeNull();
});
