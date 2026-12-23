import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { ACP_AGENTS } from '../../src/mock/fixtures/acpAgents';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, useSettings } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { PiSections } from '../../src/pages/settings/groups/Model';
import { KernelRoutes } from '../../src/pages/settings/groups/KernelRoutes';
import type { AcpAgent } from '../../src/pages/settings/api';
import type { SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

let native: Native;
let models: WireModelSettings;
/** What was saved in agentd, in order. */
let writes: Array<[string, string, unknown]>;
let refuseRuntime = false;

beforeEach(async () => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative();
  models = (await window.agenticComplex.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
  refuseRuntime = false;
  const { agentd } = window.agenticComplex;
  const real = agentd.request.bind(agentd);
  writes = [];
  agentd.request = (async (method, path, body, options) => {
    if (method !== 'GET' && (path === '/character/runtime' || path === '/model/settings')) writes.push([method, path, body]);
    return refuseRuntime && path === '/character/runtime' ? { status: 409, body: { error: 'character_busy' }, error: { code: 'character_busy' } } : real(method, path, body, options);
  }) as typeof agentd.request;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const PI = { ...WIRE_RUNTIME, backend: 'pi', provider: 'anthropic', auth_source: 'api_key' } as WireRuntimePublic;
const draw = (children: ReactNode, wire = PI) =>
  render(<SettingsHost native={native} runtime={runtimeView(wire)} models={models}>{children}</SettingsHost>);
const click = (el: Element) => act(async () => void fireEvent.click(el));
const inRow = (id: string) => within(document.querySelector<HTMLElement>(`[data-row="${id}"]`)!);
const type = (row: string, label: string, value: string) => fireEvent.change(inRow(row).getByLabelText(label, { selector: 'input' }), { target: { value } });

it("saves a Pi catalog key in the saved provider's slot", async () => {
  models = { ...models, provider: 'pi_catalog', backends: { ...models.backends, pi_catalog: { ...models.backends.pi_catalog, pi_provider: 'openrouter' } } };
  draw(<PiSections />);
  type('apikey', 'API Key', 'or-0123456789');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes).toEqual([['POST', '/model/settings', { provider: 'pi_catalog', pi_provider: 'openrouter', api_key: 'or-0123456789' }]]);
});

it('sends a new API address and the key typed for it in one request, and says so when the address alone drops the saved key', async () => {
  draw(<PiSections />);
  type('apiBase', 'API 地址', 'https://gateway.example');
  expect(writes).toEqual([]);
  type('apikey', 'API Key', 'gw-0123456789');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes).toEqual([['POST', '/model/settings', { provider: 'anthropic', base_url: 'https://gateway.example', api_key: 'gw-0123456789' }]]);
  type('apiBase', 'API 地址', 'https://other.example');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes.at(-1)).toEqual(['POST', '/model/settings', { provider: 'anthropic', base_url: 'https://other.example' }]);
  expect(screen.getByTestId('toast').textContent).toBe('模型服务地址已更改，原来的 API Key 已清除，请在「API Key」一行重新填写');
});

it("marks a provider that runs with the key in the user's Pi config, and offers no removal of that key", async () => {
  models = { ...models, provider: 'pi_catalog', backends: { ...models.backends, pi_catalog: { ...models.backends.pi_catalog, pi_provider: 'relay', has_key: true, user_key: true } } };
  const answer = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(((method: string, path: string, ...rest: []) => path === '/model/catalog'
    ? Promise.resolve({ ok: true, status: 200, body: { providers: [{ id: 'relay', name: 'My relay', user_key: true }], models: [] } })
    : answer(method as 'GET', path, ...rest)) as never);
  draw(<PiSections />);
  expect(await screen.findByRole('radio', { name: 'My relay（Pi 目录：用 Pi 配置里的密钥）' })).toBeTruthy();
  const row = within(document.querySelector<HTMLElement>('[data-row="apikey"]')!);
  expect(row.getByLabelText('API Key', { selector: 'input' })).toBeTruthy();
  expect(row.queryByRole('button', { name: '移除' })).toBeNull();
});

it('turns 无需密钥 back to API Key with a provider that needs one, and 撤销 puts both back', async () => {
  models = { ...models, provider: 'compatible' };
  draw(<PiSections />, { ...PI, provider: '', auth_source: 'local_no_auth' });
  await click(screen.getByRole('radio', { name: /^OpenAI API/ }));
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'api_key' }], ['POST', '/model/settings', { provider: 'openai' }]]);
  await click(screen.getByTestId('toast-action'));
  expect(writes.slice(2)).toEqual([['PUT', '/character/runtime', { auth_source: 'local_no_auth' }], ['POST', '/model/settings', { provider: 'compatible' }]]);
});

it("turns off the approval of Pi's tools at once, and lists what the running session asks for", async () => {
  draw(<KernelGroup />);
  openSteps();
  expect(screen.getByRole('cell', { name: 'bash' }).closest('tr')!.lastElementChild!.textContent).toBe('需审批');
  await click(screen.getByRole('switch', { name: '写文件或运行命令前请求批准' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { pi_tool_approval: false }]]);
});

describe('another engine', () => {
  const OWN = { provider: 'anthropic', model: 'claude-opus-5', effort: 'high', auth_source: 'api_key', runtime_source: 'bundled' };
  const pick = async (name: string) => {
    openSteps();
    const list = screen.queryByRole('button', { name: '更换 AI 引擎', expanded: false });
    if (list) await click(list);
    await click(screen.getAllByRole('cell', { name })[0]!.closest('tr')!);
  };
  const plugIn = (on: boolean) => (native = { ...native, saved: { ...native.saved, 'plugins.light_ai': true, 'plugins.harness_bridge': on } });

  it('is saved in one request without the provider, model and effort of the one before, which 撤销 puts back', async () => {
    plugIn(true);
    draw(<KernelGroup />, { ...PI, ...OWN } as WireRuntimePublic);
    await pick('Codex');
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'codex' }]]);
    await click(screen.getByTestId('toast-action'));
    expect(writes).toHaveLength(2);
    expect(writes[1]![2]).toMatchObject({ backend: 'pi', ...OWN });
  });

  it('turns its plug-in on only once agentd took it, and goes back when the plug-in is refused', async () => {
    plugIn(false);
    const save = vi.spyOn(window.agenticComplex!.settings, 'save').mockResolvedValue({ restart: 'none', values: {}, notApplied: [], error: 'disk_full' });
    draw(<KernelGroup />, { ...PI, ...OWN } as WireRuntimePublic);
    refuseRuntime = true;
    await pick('Codex');
    expect(save).not.toHaveBeenCalled();
    refuseRuntime = false;
    await pick('Codex');
    expect(save.mock.calls).toEqual([[{ 'plugins.harness_bridge': true }]]);
    expect(writes.at(-1)![2]).toMatchObject({ backend: 'pi', ...OWN });
  });

  it('ACP waits for its agent and is saved with it', async () => {
    plugIn(true);
    draw(<KernelGroup />, { ...PI, available_backends: [...PI.available_backends, { id: 'acp', title: 'ACP', available: true, reason: null }] } as WireRuntimePublic);
    await pick('ACP 智能体');
    expect(writes).toEqual([]);
    const agent = ACP_AGENTS.agents.find((a) => a.source === 'local' && !a.native_backend)!;
    await click((await screen.findAllByRole('cell', { name: agent.name }))[0]!.closest('tr')!);
    expect(writes).toEqual([['PUT', '/character/runtime', expect.objectContaining({ backend: 'acp', acp_agent: agent.id, acp_launcher: 'local' })]]);
  });
});

it('choosing ACP turns its plug-in on and then lists the agents', async () => {
  pluginsOn('light_ai');
  native = { ...native, saved: { ...native.saved, 'plugins.light_ai': true, 'plugins.harness_bridge': false } };
  const save = vi.spyOn(window.agenticComplex!.settings, 'save');
  draw(<KernelGroup />, { ...PI, available_backends: [PI.available_backends.find((b) => b.id === 'pi')!, { id: 'acp', title: 'ACP', available: false, reason: 'plugin_off' }] } as WireRuntimePublic);
  openSteps();
  await click(screen.getByRole('button', { name: '更换 AI 引擎' }));
  await click(screen.getAllByRole('cell', { name: 'ACP 智能体' })[0]!.closest('tr')!);
  expect(save.mock.calls).toEqual([[{ 'plugins.harness_bridge': true }]]);
  expect(await screen.findAllByRole('cell', { name: ACP_AGENTS.agents.find((a) => a.source === 'local')!.name })).not.toHaveLength(0);
});

it('a key replaced on the service card takes down the red answer of the model step, which tested the key before', async () => {
  models = { ...models, provider: 'compatible', backends: { ...models.backends, compatible: { ...models.backends.compatible, has_key: true } } };
  await window.agenticComplex!.services.save('llm', { mode: 'url', url: 'http://127.0.0.1:9000/v1', command: [], cwd: '' });
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/model/test' ? { status: 401, body: { error: 'http_401' } } as never : real(method, path, body)));
  draw(<KernelGroup />, { ...PI, provider: '' });
  openSteps();
  await waitFor(() => expect(document.querySelector('[data-row="svc_llm_key"]')).not.toBeNull());
  await click(inRow('mtest').getByRole('button', { name: '测试' }));
  await waitFor(() => expect(document.querySelector('[data-row="mtest"]')!.textContent).toContain('未能连通'));
  await click(inRow('svc_llm_key').getByRole('button', { name: '替换' }));
  fireEvent.change(document.querySelector('[data-row="svc_llm_key"] input')!, { target: { value: 'right-0123456789' } });
  await click(inRow('svc_llm_key').getByRole('button', { name: '保存' }));
  expect(document.querySelector('[data-row="mtest"]')!.textContent).not.toContain('未能连通');
});

it('offers an agent whose own tools stay on for chat and computer control only, and says why', async () => {
  const unlockable = { ready: false, error: 'acp_agent_unlockable' };
  draw(<KernelRoutes agents={ACP_AGENTS.agents as AcpAgent[]} models={{ lists: {}, failed: {}, refreshing: null, refresh: () => {} }} />,
    { ...PI, routes: { ...PI.routes, memory: { ...PI.routes.memory, ...unlockable } } } as WireRuntimePublic);
  const row = (id: string) => document.querySelector<HTMLElement>(`tr[data-row-id="${id}"]`)!;
  const offers = async (id: string) => {
    const head = within(row(id)).getAllByRole('button')[0]!;
    await click(head);
    const labels = screen.getAllByRole('option').map((o) => o.textContent);
    await click(head);
    return labels;
  };
  for (const id of ['chat', 'computer']) expect(await offers(id)).toContain('Goose');
  for (const id of ['background', 'judge', 'understand', 'memory']) expect(await offers(id)).not.toContain('Goose');
  expect(row('memory').textContent).toContain('关不掉自带的工具');
  expect(row('judge').textContent).not.toContain('关不掉自带的工具');
  expect(screen.getByText('Goose 关不掉自带的工具，只能用于对话和电脑操作')).toBeTruthy();
});

it('keeps both of two route changes made before agentd answers the first', async () => {
  let m!: SettingsModel;
  const Grab = () => ((m = useSettings().model), null);
  draw(<Grab />);
  await act(async () => void (await Promise.all([m.set('route_judge', 'codex'), m.set('route_chat', 'codex')])));
  const entry = { backend: 'codex', acp_agent: null, model: null, effort: null };
  expect(writes.at(-1)![2]).toEqual({ routes: { judge: entry, chat: entry } });
});

it('uses a local server at once, asking first when a key saved for another address goes with it', async () => {
  models = { ...models, provider: 'compatible', backends: { ...models.backends, compatible: { ...models.backends.compatible, has_key: true } } };
  const save = vi.spyOn(window.agenticComplex!.services, 'save');
  draw(<PiSections />, { ...PI, provider: '' });
  await waitFor(() => expect(screen.getByRole('button', { name: '使用 LM Studio' }).getAttribute('aria-disabled')).toBeNull());
  await click(screen.getByRole('button', { name: '使用 LM Studio' }));
  expect(save).not.toHaveBeenCalled();
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: '断开' }));
  expect(save).toHaveBeenCalledWith('llm', expect.objectContaining({ mode: 'url', url: 'http://127.0.0.1:1234/v1' }));
  expect(writes[0]).toEqual(['PUT', '/character/runtime', { auth_source: 'local_no_auth' }]);
});

it('locks the workspace and the approval of Pi while tasks are off', () => {
  pluginsOn('light_ai');
  draw(<KernelGroup />);
  openSteps();
  for (const id of ['workspace', 'piApproval']) expect(document.querySelector(`[data-row="${id}"] [inert]`), id).not.toBeNull();
});

it('drops a 测试 reply that comes back after another service was saved', async () => {
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  let reply = () => {};
  const held = new Promise<void>((r) => (reply = r));
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/model/test' && (await held), real(method, path, body)));
  const page = () => <SettingsHost native={native} runtime={runtimeView(PI)} models={models}><PiSections /></SettingsHost>;
  const test = () => document.querySelector('[data-row="mtest"]')!.textContent;
  const ui = render(page());
  await click(screen.getByRole('button', { name: '测试' }));
  models = { ...models, provider: 'xai' };
  ui.rerender(page());
  await act(async () => reply());
  expect(test()).not.toContain('已连通');
});

it('says what is installed as the first-run guide does while the other engines are off', async () => {
  pluginsOn('light_ai');
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/character/local-kernels' ? { status: 200, body: { kernels: [
    { backend: 'codex', acp_agent: null, name: 'Codex', version: null, state: 'missing' },
    { backend: 'claude', acp_agent: null, name: 'Claude Code', version: '2.1.0', state: 'ready' },
  ] } } as never : real(method, path, body)));
  const off = ['Codex', 'Claude Code'].map((title) => ({ id: title.split(' ')[0]!.toLowerCase(), title, available: false, reason: 'plugin_off' }));
  draw(<KernelGroup />, { ...PI, available_backends: [PI.available_backends.find((b) => b.id === 'pi')!, ...off], installed_runtimes: [], selected_runtime: null } as WireRuntimePublic);
  openSteps();
  await click(screen.getByRole('button', { name: '更换 AI 引擎' }));
  const row = (name: string) => screen.getAllByRole('cell', { name })[0]!.closest('tr')!.textContent;
  await waitFor(() => expect(row('Claude Code')).toMatch(/2\.1\.0.*本机已安装.*已登录/));
  expect(row('Codex')).toContain('未检测到');
});
