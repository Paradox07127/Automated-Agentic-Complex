import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { ACP_AGENTS, ACP_GONE } from '../../src/mock/fixtures/acpAgents';
import { OPEN_HELP } from '../../src/features/help/open';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, useSettings } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { BackgroundRow } from '../../src/pages/settings/groups/KernelModels';
import { PiSections } from '../../src/pages/settings/groups/Model';
import type { SettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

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
  expect(screen.getByText('模型服务地址已更改，原来的 API Key 已清除，请在「API Key」一行重新填写')).toBeTruthy();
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
  await click(screen.getByRole('button', { name: '撤销' }));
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
    await click(screen.getAllByRole('cell', { name })[0]!.closest('tr')!);
  };

  it('is saved in one request without the provider, model and effort of the one before, which 撤销 puts back', async () => {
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

  it('ACP waits for its agent and is saved with it', async () => {
    draw(<KernelGroup />, { ...PI, available_backends: [...PI.available_backends, { id: 'acp', title: 'ACP', available: true, reason: null }] } as WireRuntimePublic);
    await pick('ACP 智能体');
    expect(writes).toEqual([]);
    await click((await screen.findAllByRole('cell', { name: 'goose' }))[0]!.closest('tr')!);
    expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'acp', acp_agent: 'goose' }]]);
  });

  describe('of ACP', () => {
    const acp = (available: boolean) => [...PI.available_backends, { id: 'acp', title: 'ACP', available, reason: available ? null : 'runtime_missing' }];
    const answer = (agents: unknown[]) => {
      const { agentd } = window.agenticComplex!;
      const real = agentd.request.bind(agentd);
      agentd.request = (async (method, path, ...rest) => (path.startsWith('/character/acp/agents') ? { status: 200, body: { agents } } : real(method, path, ...rest))) as typeof agentd.request;
    };
    const table = () => within(document.querySelector<HTMLElement>('[data-row="acpAgent"]')!);

    it('with none on this computer can be opened, says how to get one and saves nothing', async () => {
      answer([]);
      draw(<KernelGroup />, { ...PI, available_backends: acp(false) } as WireRuntimePublic);
      await pick('ACP 智能体');
      expect(await table().findByText(/^这台电脑上没有找到支持 ACP 的智能体/)).toBeTruthy();
      const opened = vi.fn();
      window.addEventListener(OPEN_HELP, opened, { once: true });
      await click(table().getByRole('button', { name: '安装说明' }));
      expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ entryId: 'other-kernels' });
      expect(writes).toEqual([]);
    });

    it('whose picked agent is gone still shows it, as not found, and stops at the first step', async () => {
      answer([ACP_AGENTS[0]!, ACP_GONE]);
      draw(<KernelGroup />, { ...PI, provider: '', backend: 'acp', acp_agent: ACP_GONE.id, available_backends: acp(true), ready: false, error: 'acp_agent_missing' } as WireRuntimePublic);
      openSteps();
      const gone = (await table().findAllByRole('cell', { name: 'Qwen Code' }))[0]!.closest('tr')!;
      expect(gone.textContent).toContain('这台电脑上找不到');
      expect(within(gone).getByRole('radio').getAttribute('aria-checked')).toBe('true');
      expect(within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getAllByRole('listitem')[0]!.textContent).toContain('这台电脑上找不到所选的 ACP 智能体');
      await click(gone);
      expect(writes).toEqual([]);
      await click(table().getAllByRole('cell', { name: 'OpenCode' })[0]!.closest('tr')!);
      expect(writes).toEqual([['PUT', '/character/runtime', { backend: 'acp', acp_agent: 'opencode' }]]);
    });

    it('lists an agent installed since when the engines are detected again', async () => {
      answer([]);
      draw(<KernelGroup />, { ...PI, available_backends: acp(false) } as WireRuntimePublic);
      await pick('ACP 智能体');
      answer([ACP_AGENTS[0]!]);
      await click(screen.getAllByRole('button', { name: '重新检测' })[0]!);
      expect((await table().findAllByRole('cell', { name: 'OpenCode' })).length).toBeGreaterThan(0);
    });

    it('does not go back to the agent picked before while it is not on this computer', async () => {
      answer([ACP_AGENTS[0]!]);
      draw(<KernelGroup />, { ...PI, acp_agent: ACP_GONE.id, available_backends: acp(true) } as WireRuntimePublic);
      await act(async () => {});
      await pick('ACP 智能体');
      expect(writes).toEqual([]);
    });
  });
});

it('a key replaced takes down the red answer of the model step, which tested the key before', async () => {
  models = { ...models, provider: 'compatible', backends: { ...models.backends, compatible: { ...models.backends.compatible, has_key: true } } };
  await window.agenticComplex!.services.save('llm', { mode: 'url', url: 'http://127.0.0.1:9000/v1', command: [], cwd: '' });
  const agentd = window.agenticComplex!.agentd;
  const real = agentd.request.bind(agentd);
  vi.spyOn(agentd, 'request').mockImplementation(async (method, path, body) => (path === '/model/test' ? { status: 401, body: { error: 'http_401' } } as never : real(method, path, body)));
  draw(<KernelGroup />, { ...PI, provider: '' });
  openSteps();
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

it('takes the address of a model on this computer without a key, and one elsewhere with a key again', async () => {
  models = { ...models, provider: 'compatible' };
  const save = vi.spyOn(window.agenticComplex!.services, 'save');
  draw(<PiSections />, { ...PI, provider: '' });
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
  await go('http://127.0.0.1:1234/v1');
  expect(writes).toEqual([['PUT', '/character/runtime', { auth_source: 'local_no_auth' }]]);
  await go('http://10.0.0.5:8000/v1');
  expect(writes.at(-1)).toEqual(['PUT', '/character/runtime', { auth_source: 'api_key' }]);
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
  draw(<PiSections />, { ...PI, provider: '' });
  await waitFor(() => expect(inRow('svc_llm').getByRole('textbox')).toHaveProperty('disabled', false));
  fireEvent.change(inRow('svc_llm').getByRole('textbox'), { target: { value: 'http://127.0.0.1:1234/v1' } });
  await click(inRow('svc_llm').getByRole('button', { name: '保存' }));
  expect(writes.map(([, , body]) => body)).toEqual([{ auth_source: 'local_no_auth' }, { auth_source: 'api_key' }]);
});

it('signs in through the app without choosing that sign-in before it came through', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  draw(<KernelGroup />, WIRE_RUNTIME);
  openSteps();
  await click(inRow('kernelLogin').getByRole('button', { name: '登录' }));
  expect(request).toHaveBeenCalledWith('POST', '/character/login/start', {}, undefined);
  expect(writes).toEqual([]);
});

it('says on the row of 后台用的模型 which sign-in it uses now, or why it cannot run and what to do', () => {
  const background = { backend: 'claude', acp_agent: null, runtime_source: 'local', executable: null, auth_source: 'existing_login', provider: '', model: '', effort: null } as const;
  const claude = { ...WIRE_RUNTIME.installed_runtimes[0]!, backend: 'claude' as const, path: '/opt/claude', authenticated: false, login_command: 'claude auth login' };
  const wire = (route: Partial<WireRuntimePublic['routes']['background']>): WireRuntimePublic => ({ ...WIRE_RUNTIME, background,
    available_backends: [...WIRE_RUNTIME.available_backends, { id: 'claude', title: 'Claude Code', available: true, reason: null }],
    installed_runtimes: [...WIRE_RUNTIME.installed_runtimes, claude],
    routes: { ...WIRE_RUNTIME.routes, background: { backend: 'claude', ready: true, error: null, using: null, ...route } } });
  const row = () => document.querySelector('[data-row="background"]')!.textContent;
  draw(<KernelGroup />, wire({ using: { backend: 'claude', auth_source: 'product_login', email: null } }));
  openSteps();
  expect(row()).toContain('Claude Code 自己的登录没有登录，现在自动改用在应用内登录的 Claude Code 账号');
  cleanup();
  draw(<KernelGroup />, wire({ ready: false, error: 'native_login_required' }));
  openSteps();
  expect(row()).toContain('claude auth login');
  expect(inRow('background').getByRole('button', { name: '重新检测' })).toBeTruthy();
});

it('says in the account step which sign-in is used in place of the signed-out one', () => {
  draw(<KernelGroup />, { ...WIRE_RUNTIME, routes: { ...WIRE_RUNTIME.routes, chat: { ...WIRE_RUNTIME.routes.chat, using: { backend: 'codex', auth_source: 'product_login', email: 'me@example.com' } } } });
  const step = within(screen.getByRole('list', { name: 'AI 引擎设置步骤' })).getAllByRole('listitem')[1]!.textContent;
  expect(step).toContain('me@example.com');
  expect(step).toContain('Codex 自己的登录没有登录，现在自动改用在应用内登录的 Codex 账号');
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
