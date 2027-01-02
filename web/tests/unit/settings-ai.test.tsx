import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { ACP_AGENTS, ACP_GONE } from '../../src/mock/fixtures/acpAgents';
import { runtime } from '../../src/mock/runtime';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, useSettings } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { BackgroundRow } from '../../src/pages/settings/groups/KernelModels';
import { PiSections } from '../../src/pages/settings/groups/Model';
import type { SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

let native: Native;
let models: WireModelSettings;
/** What was saved in agentd, in order. */
let writes: Array<[string, string, unknown]>;

beforeEach(async () => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative();
  models = (await window.agenticComplex.agentd.request<WireModelSettings>('GET', '/model/settings')).body as WireModelSettings;
  const { agentd } = window.agenticComplex;
  const real = agentd.request.bind(agentd);
  writes = [];
  agentd.request = (async (method, path, body, options) => {
    if (method !== 'GET' && (path === '/character/runtime' || path === '/model/settings')) writes.push([method, path, body]);
    return real(method, path, body, options);
  }) as typeof agentd.request;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const PI = { ...WIRE_RUNTIME, backend: 'pi', auth_source: 'api_key' } as WireRuntimePublic;
const draw = (children: ReactNode, wire = PI) =>
  render(<SettingsHost native={native} runtime={runtimeView(wire)} models={models}>{children}</SettingsHost>);
const click = (el: Element) => act(async () => void fireEvent.click(el));
const inRow = (id: string) => within(document.querySelector<HTMLElement>(`[data-row="${id}"]`)!);
const type = (row: string, label: string, value: string) => fireEvent.change(inRow(row).getByLabelText(label, { selector: 'input' }), { target: { value } });

it("saves a Pi catalog key in the saved provider's slot", async () => {
  models = { ...models, provider: 'pi_catalog', backends: { ...models.backends, pi_catalog: { ...models.backends.pi_catalog, pi_provider: 'openrouter' } } };
  draw(<PiSections />);
  const input = inRow('apikey').getByLabelText('API Key', { selector: 'input' });
  fireEvent.paste(input, { clipboardData: { getData: () => 'Authorization: Bearer "or-0123456789"' } });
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
  expect(screen.getByText('模型服务地址已更改，原来的 API Key 不会发到新地址，请在「API Key」一行填写新地址的 Key')).toBeTruthy();
});

it("marks a provider that runs with the key in the user's Pi config, and offers no removal of that key", async () => {
  models = { ...models, provider: 'pi_catalog', backends: { ...models.backends, pi_catalog: { ...models.backends.pi_catalog, pi_provider: 'relay', has_key: true, user_key: true } } };
  const answer = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(((method: string, path: string, ...rest: []) => path === '/model/catalog'
    ? Promise.resolve({ ok: true, status: 200, body: { providers: [{ id: 'relay', name: 'My relay', user_key: true }], models: [] } })
    : answer(method as 'GET', path, ...rest)) as never);
  draw(<PiSections />);
  expect(await screen.findByRole('radio', { name: 'My relay' })).toBeTruthy();
  expect(inRow('svc-relay').getByText('用 Pi 配置里的密钥')).toBeTruthy();
  const row = within(document.querySelector<HTMLElement>('[data-row="apikey"]')!);
  expect(row.getByLabelText('API Key', { selector: 'input' })).toBeTruthy();
  expect(row.queryByRole('button', { name: '移除' })).toBeNull();
});

it('turns 无需密钥 back to API Key with a provider that needs one, and 撤销 puts both back', async () => {
  models = { ...models, provider: 'compatible' };
  draw(<PiSections />, { ...PI, provider: '', auth_source: 'local_no_auth' });
  await click(screen.getByRole('button', { name: 'OpenAI API' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'api_key' }], ['POST', '/model/settings', { provider: 'openai' }]]);
  await click(screen.getByRole('button', { name: '撤销' }));
  expect(writes.slice(2)).toEqual([['PUT', '/character/runtime', { auth_source: 'local_no_auth' }], ['POST', '/model/settings', { provider: 'compatible' }]]);
});

it('asks before it stops asking, and saves the other choices at once', async () => {
  draw(<KernelGroup />, WIRE_RUNTIME);
  await click(inRow('approvalMode').getByRole('radio', { name: '每次问我' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { approval_mode: 'ask' }]]);
  await click(inRow('approvalMode').getByRole('radio', { name: '全部放行' }));
  expect(writes).toHaveLength(1);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '全部放行' }));
  expect(writes[1]).toEqual(['PUT', '/character/runtime', { approval_mode: 'all' }]);
});

it('says when the engine asks every time in place of the chosen mode', () => {
  draw(<KernelGroup />, { ...WIRE_RUNTIME, approval_applied: 'ask' });
  expect(document.querySelector('[data-row="approvalMode"]')!.textContent).toContain('现在不能用「自动」');
});

it('says for an ACP engine alone that 每次问我 and 联网 reach only what it passes through the app', () => {
  const said = () => ['approvalMode', 'webAccess'].map((id) => document.querySelector(`[data-row="${id}"]`)!.textContent!.includes('只管'));
  const { unmount } = draw(<KernelGroup />, runtime('acp'));
  expect(said()).toEqual([true, true]);
  unmount();
  draw(<KernelGroup />, WIRE_RUNTIME);
  expect(said()).toEqual([false, false]);
});

it("says when the user's own set-up of the engine has no effect, and whose model service their Codex uses", () => {
  const line = '你在 Codex 中自行配置的 MCP 服务器和其他设置在这里不生效';
  const { unmount } = draw(<KernelGroup />, { ...WIRE_RUNTIME, selected_runtime: { ...WIRE_RUNTIME.selected_runtime!, auth_method: 'own_provider' } });
  expect(inRow('kernelLogin').getByText('用 Codex 中设定的模型服务')).toBeTruthy();
  expect(document.body.textContent).not.toContain(line);
  unmount();
  draw(<KernelGroup />, { ...WIRE_RUNTIME, auth_source: 'product_login' });
  expect(document.body.textContent).toContain(line);
});

it('puts Claude Code on the Anthropic key, which leaves the setup of its own on', async () => {
  const claude = { ...WIRE_RUNTIME.installed_runtimes[0]!, backend: 'claude' as const, path: '/opt/claude', login_command: 'claude auth login' };
  const wire = { ...WIRE_RUNTIME, backend: 'claude', installed_runtimes: [...WIRE_RUNTIME.installed_runtimes, claude], selected_runtime: claude,
    available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }] } as WireRuntimePublic;
  const { unmount } = draw(<KernelGroup />, wire);
  expect(document.querySelector('[data-row="apikey"]')).toBeNull();
  await click(within(document.getElementById('set-acct')!).getByRole('radio', { name: 'Anthropic API' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'api_key' }]]);
  unmount();
  draw(<KernelGroup />, { ...wire, auth_source: 'api_key' });
  expect(document.querySelector('[data-row="apikey"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('在这里不生效');
  expect(document.querySelector('[data-row="acctAddress"]')).toBeNull();
  cleanup();
  // A key typed here would go to the address saved for Pi: it shows, and a new one goes with the key.
  models = { ...models, backends: { ...models.backends, anthropic: { ...models.backends.anthropic, base_url: 'https://relay.example' } } };
  draw(<KernelGroup />, { ...wire, auth_source: 'api_key' });
  expect(inRow('acctAddress').getByDisplayValue('https://relay.example')).toBeTruthy();
  cleanup();
  // 移除 takes out the key alone: an address typed beside it stays typed and unsaved.
  models = { ...models, key_elsewhere: ['anthropic'], backends: { ...models.backends, anthropic: { ...models.backends.anthropic, has_key: false } } };
  draw(<KernelGroup />, { ...wire, auth_source: 'api_key' });
  type('acctAddress', 'API 地址', 'https://draft.example');
  await click(inRow('apikey').getByRole('button', { name: '移除' }));
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(writes.at(-1)).toEqual(['POST', '/model/settings', { provider: 'anthropic', clear_key: true }]);
  expect(inRow('acctAddress').getByDisplayValue('https://draft.example')).toBeTruthy();
});

it('takes no way to pay while it switches to another engine', async () => {
  const { agentd } = window.agenticComplex!;
  const real = agentd.request.bind(agentd);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (method === 'PUT' && path === '/character/runtime' && (await held), real(method, path, body)));
  draw(<KernelGroup />, WIRE_RUNTIME);
  const key = () => screen.getByRole('radio', { name: 'OpenAI API' });
  expect(isDisabled(key())).toBe(false);
  await click(await screen.findByRole('radio', { name: /^Pi/ }));
  expect(isDisabled(key())).toBe(true);
  await act(async () => release());
});

describe('another engine', () => {
  const OWN = { model: 'claude-opus-5', effort: 'high', auth_source: 'api_key', runtime_source: 'bundled' };
  const pick = async (name: string) => {
    await click(await screen.findByRole('radio', { name: new RegExp(`${name}`) }));
  };

  it('is saved in one request without the model and effort of the one before, which 撤销 puts back', async () => {
    draw(<KernelGroup />, { ...PI, ...OWN } as WireRuntimePublic);
    await pick('Codex');
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'codex' }]]);
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(writes).toHaveLength(2);
    expect(writes[1]![2]).toMatchObject({ backend: 'pi', ...OWN });
  });

  it('is saved by a click on the one agentd picked by itself', async () => {
    draw(<KernelGroup />, { ...PI, auto_selected: true });
    await pick('Pi');
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'pi' }]]);
  });

  it('that is an ACP agent is saved with ACP', async () => {
    draw(<KernelGroup />);
    await pick('goose');
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'acp', acp_agent: 'goose' }]]);
  });

  it('that is not installed is not saved: its command to install it shows', async () => {
    draw(<KernelGroup />, { ...PI, available_backends: [...PI.available_backends, { id: 'claude', title: 'Claude Code', available: false, reason: 'runtime_missing' }] } as WireRuntimePublic);
    await pick('Claude Code');
    expect(writes).toEqual([]);
    expect(document.querySelector('[data-row="kcur"]')!.textContent).toContain('npm install -g @anthropic-ai/claude-code');
  });

  const answer = (agents: unknown[]) => {
    const { agentd } = window.agenticComplex!;
    const real = agentd.request.bind(agentd);
    agentd.request = (async (method, path, ...rest) => (path.startsWith('/character/acp/agents') ? { status: 200, body: { agents } } : real(method, path, ...rest))) as typeof agentd.request;
  };

  it('that is an agent gone since still shows as picked, and says so', async () => {
    answer([ACP_AGENTS[0]!, ACP_GONE]);
    draw(<KernelGroup />, { ...PI, provider: '', backend: 'acp', acp_agent: ACP_GONE.id, ready: false, error: 'acp_agent_missing' } as WireRuntimePublic);
    const gone = await screen.findByRole('radio', { name: /Qwen Code/ });
    expect(gone.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('[data-row="kcur"]')!.textContent).toContain('这台电脑上找不到所选的 ACP 智能体');
    await click(gone);
    expect(writes).toEqual([]);
    await pick('OpenCode');
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'acp', acp_agent: 'opencode' }]]);
  });

  it('that is an agent installed since is listed when the engines are detected again', async () => {
    answer([]);
    draw(<KernelGroup />);
    await act(async () => {});
    expect(screen.queryByRole('radio', { name: /OpenCode/ })).toBeNull();
    answer([ACP_AGENTS[0]!]);
    await click(screen.getAllByRole('button', { name: '重新检测' })[0]!);
    expect(await screen.findByRole('radio', { name: /OpenCode/ })).toBeTruthy();
  });
});

it('a key replaced takes down the red answer of the test, which tested the key before', async () => {
  models = { ...models, provider: 'compatible', backends: { ...models.backends, compatible: { ...models.backends.compatible, has_key: true } } };
  await window.agenticComplex!.services.save('llm', { mode: 'url', url: 'http://127.0.0.1:9000/v1', command: [], cwd: '' });
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/model/test' ? { status: 401, body: { error: 'http_401' } } as never : real(method, path, body)));
  draw(<KernelGroup />, { ...PI, provider: '' });
  await waitFor(() => expect(inRow('svc_llm').getByRole('textbox')).toHaveProperty('value', 'http://127.0.0.1:9000/v1'));
  await click(inRow('mtest').getByRole('button', { name: '测试' }));
  await waitFor(() => expect(document.querySelector('[data-row="mtest"]')!.textContent).toContain('未能连通'));
  await click(inRow('apikey').getByRole('button', { name: '替换' }));
  fireEvent.change(document.querySelector('[data-row="apikey"] input')!, { target: { value: 'right-0123456789' } });
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(document.querySelector('[data-row="mtest"]')!.textContent).not.toContain('未能连通');
});

it('offers the background work no agent whose own tools stay on, and says why', async () => {
  draw(<BackgroundRow agents={ACP_AGENTS} models={{ lists: {}, failed: {}, refreshing: null, refresh: () => {} }} />,
    { ...PI, routes: { ...PI.routes, background: { ...PI.routes.background, ready: false, error: 'acp_agent_unlockable' } } } as WireRuntimePublic);
  const row = document.querySelector<HTMLElement>('[data-row="background"]')!;
  await click(within(row).getAllByRole('button')[0]!);
  expect(screen.getAllByRole('option').map((o) => o.textContent)).not.toContain('goose');
  expect(row.textContent).toContain('后台工作不会交给它');
  expect(row.textContent).toContain('goose、Kimi Code 关不掉自带的工具，不能用于后台');
});

it('says that Pi does the background work when the main engine is an agent whose own tools stay on', async () => {
  draw(<BackgroundRow agents={ACP_AGENTS} models={{ lists: {}, failed: {}, refreshing: null, refresh: () => {} }} />,
    { ...PI, backend: 'acp', acp_agent: 'goose', background: null, routes: { ...PI.routes, background: { backend: 'pi', ready: true, error: null, using: null } } } as WireRuntimePublic);
  expect(document.querySelector('[data-row="background"]')!.textContent).toContain('后台工作改由内置引擎 Pi');
});

it('keeps both of two changes to 后台用的模型 made before agentd answers the first', async () => {
  let m!: SettingsModel;
  const Grab = () => ((m = useSettings().model), null);
  draw(<Grab />);
  await act(async () => void (await Promise.all([m.set('background', 'codex'), m.set('backgroundModel', 'gpt-5')])));
  expect(writes.at(-1)![2]).toEqual({ background: { backend: 'codex', acp_agent: null, model: 'gpt-5' } });
});

it('takes the address of a model on the local network without a key, one elsewhere with a key again, and leaves the choice to the user at both', async () => {
  models = { ...models, provider: 'compatible' };
  const save = vi.spyOn(window.agenticComplex!.services, 'save');
  draw(<PiSections />);
  await waitFor(() => expect(inRow('svc_llm').getByRole('textbox')).toHaveProperty('disabled', false));
  const go = async (url: string) => {
    fireEvent.change(inRow('svc_llm').getByRole('textbox'), { target: { value: url } });
    await click(inRow('svc_llm').getByRole('button', { name: '保存' }));
    expect(save).toHaveBeenLastCalledWith('llm', expect.objectContaining({ mode: 'url', url }));
  };
  // A key typed while the address is not saved would go to the one that runs.
  fireEvent.change(inRow('svc_llm').getByRole('textbox'), { target: { value: 'http://10.0.0.5:8000/v1' } });
  type('apikey', 'API Key', 'sk-0123456789');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes).toEqual([]);
  await go('http://10.0.0.5:8000/v1');
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'local_no_auth' }]]);
  await go('http://127.0.0.1:1234/v1');
  expect(writes).toHaveLength(1);
  await go('https://gateway.example/v1');
  expect(writes.at(-1)).toEqual(['PUT', '/character/runtime', { auth_source: 'api_key' }]);
  // Many self-hosted servers take any placeholder.
  type('apikey', 'API Key', 'x');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes.at(-1)).toEqual(['POST', '/model/settings', { provider: 'compatible', api_key: 'x' }]);
  await click(inRow('apikey').getByRole('radio', { name: '无需密钥' }));
  expect(writes.at(-1)).toEqual(['PUT', '/character/runtime', { auth_source: 'local_no_auth' }]);
  const saves = writes.length;
  await go('https://other.example/v1');
  expect(writes).toHaveLength(saves);
});

it('saves Pi with the address of a model on this computer while no engine was picked by the user', async () => {
  models = { ...models, provider: 'compatible' };
  draw(<PiSections />, { ...PI, provider: '', auth_source: 'existing_login', auto_selected: true });
  await waitFor(() => expect(inRow('svc_llm').getByRole('textbox')).toHaveProperty('disabled', false));
  fireEvent.change(inRow('svc_llm').getByRole('textbox'), { target: { value: 'http://127.0.0.1:1234/v1' } });
  await click(inRow('svc_llm').getByRole('button', { name: '保存' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'pi', auth_source: 'local_no_auth' }]]);
});

it('turns the model of the user off with an emptied address, one a command of this computer starts too', async () => {
  models = { ...models, provider: 'compatible' };
  for (const mode of ['url', 'local'] as const) {
    await window.agenticComplex!.services.save('llm', { mode, url: 'http://127.0.0.1:9000/v1', command: mode === 'local' ? ['serve'] : [], cwd: '' });
    draw(<PiSections />, { ...PI, provider: '', auth_source: 'local_no_auth' });
    const field = inRow('svc_llm').getByRole('textbox');
    await waitFor(() => expect(field).toHaveProperty('disabled', false));
    fireEvent.change(field, { target: { value: '' } });
    await click(inRow('svc_llm').getByRole('button', { name: '保存' }));
    expect((await window.agenticComplex!.services.read()).llm).toEqual({ mode: 'off', url: '', command: [], cwd: '' });
    cleanup();
  }
  expect(writes).toEqual([]);
});

it('puts the way without a key back when the address it was changed for is not saved', async () => {
  models = { ...models, provider: 'compatible' };
  vi.spyOn(window.agenticComplex!.services, 'save').mockRejectedValue({ code: 'failed', detail: '磁盘只读' });
  draw(<PiSections />);
  await waitFor(() => expect(inRow('svc_llm').getByRole('textbox')).toHaveProperty('disabled', false));
  fireEvent.change(inRow('svc_llm').getByRole('textbox'), { target: { value: 'http://127.0.0.1:1234/v1' } });
  await click(inRow('svc_llm').getByRole('button', { name: '保存' }));
  expect(writes.map(([, , body]) => body)).toEqual([{ auth_source: 'local_no_auth' }, { auth_source: 'api_key' }]);
});

it('signs in through the app without choosing that sign-in before it came through', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  draw(<KernelGroup />, WIRE_RUNTIME);
  await click(inRow('kernelLogin').getByRole('button', { name: '在应用内登录' }));
  expect(request).toHaveBeenCalledWith('POST', '/character/login/start', {}, undefined);
  expect(writes).toEqual([]);
});

it('says on the row of 后台用的模型 which sign-in it uses now, or why it cannot run and what to do', () => {
  const background = { backend: 'claude', acp_agent: null, runtime_source: 'local', executable: null, auth_source: 'existing_login', provider: '', model: '', effort: null } as const;
  const claude = { ...WIRE_RUNTIME.installed_runtimes[0]!, backend: 'claude' as const, path: '/opt/claude', authenticated: false, login_command: 'claude auth login' };
  const wire = (route: Partial<WireRuntimePublic['routes']['background']>): WireRuntimePublic => ({ ...WIRE_RUNTIME, background,
    available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
    installed_runtimes: [...WIRE_RUNTIME.installed_runtimes, claude],
    routes: { ...WIRE_RUNTIME.routes, background: { backend: 'claude', ready: true, error: null, local: false, using: null, ...route } } });
  const row = () => document.querySelector('[data-row="background"]')!.textContent;
  draw(<KernelGroup />, wire({ using: { backend: 'claude', auth_source: 'product_login', email: null } }));
  expect(row()).toContain('Claude Code 自己的登录没有登录，现在自动改用在应用内登录的 Claude Code 账号');
  cleanup();
  draw(<KernelGroup />, wire({ ready: false, error: 'native_login_required' }));
  expect(row()).toContain('claude auth login');
  expect(inRow('background').getByRole('button', { name: '重新检测' })).toBeTruthy();
});

it('says which sign-in is used in place of the signed-out one', () => {
  draw(<KernelGroup />, { ...WIRE_RUNTIME, routes: { ...WIRE_RUNTIME.routes, chat: { ...WIRE_RUNTIME.routes.chat, using: { backend: 'codex', auth_source: 'product_login', email: 'me@example.com' } } } });
  expect(document.querySelector('[data-row="kernelLogin"]')!.textContent).toContain('me@example.com');
  expect(document.querySelector('[data-row="kcur"]')!.textContent).toContain('Codex 自己的登录没有登录，现在自动改用在应用内登录的 Codex 账号');
});

it('locks the workspace and the asking of Pi while tasks are off', () => {
  pluginsOn('light_ai');
  draw(<KernelGroup />);
  for (const id of ['workspace', 'approvalMode']) expect(document.querySelector(`[data-row="${id}"] [inert]`), id).not.toBeNull();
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

it('pays for Codex with an API key once that is picked, and shows its field', async () => {
  draw(<KernelGroup />, WIRE_RUNTIME);
  await click(screen.getByRole('radio', { name: 'OpenAI API' }));
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'api_key' }]]);
  expect(inRow('apikey').getByLabelText('API Key', { selector: 'input' })).toBeTruthy();
  expect(document.querySelector('[data-row="acctAddress"]')).toBeNull();
});

it('shows and saves a non-official OpenAI address for Codex on API key', async () => {
  models = { ...models, backends: { ...models.backends, openai: { ...models.backends.openai, base_url: 'https://relay.example/v1' } } };
  draw(<KernelGroup />, { ...WIRE_RUNTIME, auth_source: 'api_key' });
  expect(inRow('acctAddress').getByDisplayValue('https://relay.example/v1')).toBeTruthy();
  type('acctAddress', 'API 地址', 'https://api.openai.com/v1');
  type('apikey', 'API Key', 'sk-0123456789');
  await click(inRow('apikey').getByRole('button', { name: '保存' }));
  expect(writes).toEqual([['POST', '/model/settings', { provider: 'openai', base_url: 'https://api.openai.com/v1', api_key: 'sk-0123456789' }]]);
});

it('tests the engine that is picked, not only Pi, and drops the answer once another way to pay is picked', async () => {
  const { agentd } = window.agenticComplex!;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/model/test' ? { status: 400, error: { code: 'native_login_required' } } as never : real(method, path, body)));
  draw(<KernelGroup />, WIRE_RUNTIME);
  // The page has read its lists: an answer is kept only for the settings it was asked with.
  await screen.findByRole('button', { name: /更多引擎/ });
  await click(inRow('mtest').getByRole('button', { name: '测试' }));
  const row = () => document.querySelector('[data-row="mtest"]')!.textContent;
  await waitFor(() => expect(row()).toContain('当前 AI 引擎尚未登录'));
  await click(screen.getByRole('radio', { name: 'OpenAI API' }));
  expect(row()).not.toContain('尚未登录');
});

it('lists the common agents this computer does not have, each with the command that installs it', async () => {
  const run = vi.spyOn(window.agenticComplex!.open, 'runInTerminal').mockResolvedValue(undefined as never);
  draw(<KernelGroup />);
  await click(await screen.findByRole('button', { name: /更多引擎/ }));
  const row = document.querySelector<HTMLElement>('[data-row="more-qwen-code"]')!;
  expect(row.textContent).toContain('npm install -g @qwen-code/qwen-code');
  // OpenCode is installed: it has a card above.
  expect(document.querySelector('[data-row="more-opencode"]')).toBeNull();
  await click(within(row).getByRole('button', { name: '在终端运行' }));
  expect(run).toHaveBeenCalledWith('npm install -g @qwen-code/qwen-code');
});

it('shows the version beside the name of an engine whose version is known', async () => {
  draw(<KernelGroup />, WIRE_RUNTIME);
  expect(screen.getByRole('radio', { name: /Codex/ }).textContent).toContain('0.51.0');
  expect((await screen.findByRole('radio', { name: /OpenCode/ })).textContent).toContain('1.4.2');
});

it('offers the thinking strength of a ChatGPT model, and 刷新列表 asks the service', async () => {
  models = { ...models, provider: 'chatgpt', backends: { ...models.backends, chatgpt: { ...models.backends.chatgpt, model: 'gpt-known' } },
    chatgpt: { active: 'a', pending: false, error: null, profiles: [{ id: 'a', email: 'a@example.com', connected: true, sharing: true }] } } as typeof models;
  const answer = window.agenticComplex!.agentd.request.bind(window.agenticComplex!.agentd);
  const asked: unknown[] = [];
  const row = { id: 'gpt-known', name: 'GPT Known', context_window: 272000, max_tokens: 128000, input: ['text', 'image'], reasoning: true, thinking_levels: ['low', 'high'], priced: null };
  vi.spyOn(window.agenticComplex!.agentd, 'request').mockImplementation(((method: string, path: string, body: unknown, ...rest: []) => {
    if (path !== '/model/catalog') return answer(method as 'GET', path, body as never, ...rest);
    asked.push(body);
    return Promise.resolve({ ok: true, status: 200, body: { providers: [], models: [row] } });
  }) as never);
  draw(<PiSections />);
  await waitFor(() => expect(document.querySelector('[data-row="chatModel"]')!.textContent).toContain('图像输入 │ 思考'));
  expect(inRow('think').getByRole('button', { name: '思考强度' })).toHaveProperty('disabled', false);
  await click(inRow('chatModel').getByRole('button', { name: '刷新列表' }));
  expect(asked).toEqual([{}, { refresh: true }]);
  row.reasoning = false;
  await click(inRow('chatModel').getByRole('button', { name: '刷新列表' }));
  await waitFor(() => expect(document.querySelector('[data-row="think"]')!.textContent).toContain('这个模型没有可选的思考强度'));
  expect(inRow('think').getByRole('button', { name: '思考强度' })).toHaveProperty('disabled', true);
});

it('defaults an unread compatible context window to 128K and enforces the 16384 minimum', async () => {
  models = { ...models, provider: 'compatible', backends: { ...models.backends, compatible: { ...models.backends.compatible, context_window: undefined } } };
  draw(<PiSections />);
  const input = inRow('ctxWindow').getByRole<HTMLInputElement>('spinbutton');
  expect(input.getAttribute('aria-valuemin')).toBe('16384');
  expect(input.getAttribute('aria-valuenow')).toBe('128000');
  fireEvent.change(input, { target: { value: '4096' } });
  fireEvent.blur(input);
  await waitFor(() => expect(writes.at(-1)).toEqual(['POST', '/model/settings', { provider: 'compatible', context_window: 16384 }]));
});
