import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { ApplyBar } from '../../src/pages/settings/ApplyBar';
import { runtimeView, useSettings } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import type { ModelInit, SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

let native: Native;
let models: WireModelSettings;

beforeEach(async () => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  models = (await window.agenticComplex.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const PI = { ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key' } as WireRuntimePublic;
const draw = (children: ReactNode, init?: ModelInit, wire = PI) =>
  render(<SettingsHost native={native} runtime={runtimeView(wire)} models={models} init={init}>{children}</SettingsHost>);
const click = (el: Element) => act(async () => void fireEvent.click(el));

it("saves a Pi catalog key in the saved provider's slot, and no key while its provider or address is a draft", async () => {
  const saved = models;
  models = { ...saved, provider: 'pi_catalog', backends: { ...saved.backends, pi_catalog: { ...saved.backends.pi_catalog, pi_provider: 'openrouter' } } };
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  const key = () => within(document.querySelector<HTMLElement>('[data-row="apikey"]')!);
  const save = async (value: string) => {
    fireEvent.change(key().getByLabelText('API Key', { selector: 'input' }), { target: { value } });
    await click(key().getByRole('button', { name: '保存' }));
  };
  draw(<PiSections />);
  await save('or-0123456789');
  cleanup();
  draw(<PiSections />, { draft: { piProvider: 'groq' } });
  await save('gsk-0123456789');
  cleanup();
  models = saved;
  draw(<PiSections />, { draft: { apiBase: 'https://gateway.example' } });
  await click(key().getByRole('button', { name: '替换' }));
  await click(key().getByRole('button', { name: '移除' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(request.mock.calls.filter((c) => c[0] === 'POST' && c[1] === '/model/settings').map((c) => c[2])).toEqual([{ provider: 'pi_catalog', pi_provider: 'openrouter', api_key: 'or-0123456789' }]);
});

it('turns 无需密钥 back to API Key when a provider that needs one is picked', async () => {
  models = { ...models, provider: 'compatible' };
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  draw(<><PiSections /><ApplyBar /></>, undefined, { ...PI, provider: '', auth_source: 'local_no_auth' });
  await click(screen.getByRole('radio', { name: /^OpenAI API/ }));
  await click(screen.getByRole('button', { name: '应用' }));
  expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { auth_source: 'api_key' }, undefined);
});

it('turns off the approval of Pi\'s tools only with 应用, and lists what the running session asks for', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  draw(<><KernelGroup /><ApplyBar /></>);
  openSteps();
  const bash = () => screen.getByRole('cell', { name: 'bash' }).closest('tr')!.lastElementChild!.textContent;
  expect(bash()).toBe('需审批');
  await click(screen.getByRole('switch', { name: '写文件或运行命令前请求批准' }));
  expect(bash()).toBe('需审批');
  expect(request.mock.calls.some(([method]) => method === 'PUT')).toBe(false);
  await click(screen.getByRole('button', { name: '应用' }));
  expect(request).toHaveBeenCalledWith('PUT', '/character/runtime', { pi_tool_approval: false }, undefined);
});

it('keeps a draft made while 应用 runs and a row edited since it was sent', async () => {
  const card = { mode: 'off', url: '', ssh_host: '', start_script: '', command: '', cwd: '' };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  vi.spyOn(window.agenticComplex!.services, 'save').mockImplementation(() => gate.then(() => ({ ok: true as const })));
  let m!: SettingsModel;
  function Grab() {
    m = useSettings().model;
    return null;
  }
  draw(<Grab />, { draft: { svc_tts: JSON.stringify(card), svc_motion: JSON.stringify(card) } });
  let applied!: Promise<boolean>;
  await act(async () => void (applied = m.applyAll()));
  act(() => void m.set('chatModel', 'claude-sonnet-5'));
  act(() => m.setDraft((d) => ({ ...d, svc_motion: JSON.stringify({ ...card, mode: 'url', url: 'http://10.0.0.5:7860' }) })));
  await act(async () => {
    release();
    await applied;
  });
  expect(Object.keys(m.draft).sort()).toEqual(['chatModel', 'svc_motion']);
});
