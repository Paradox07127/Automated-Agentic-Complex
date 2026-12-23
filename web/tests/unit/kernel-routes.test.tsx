import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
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
