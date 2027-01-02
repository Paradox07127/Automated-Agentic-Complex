// 实时桌面协作: its own key, and sharing that only the host starts and stops.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { LiveModelsResponse } from '../../src/bridge/agentd-routes.generated';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { LiveScreen } from '../../src/pages/settings/groups/LiveScreen';
import { isDisabled, whyOff } from './dom';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const button = (name: string) => screen.getByRole('button', { name });
const draw = () => render(<SettingsHost><LiveScreen /></SettingsHost>);
/** agentd with a key saved, whose sharing state is `on()`. */
const keyed = (on: () => boolean) =>
  request.mockImplementation(async (_, path) => ({ status: 200, body: path === '/live/key' ? { has_key: true, shared: false, payer: 'key', model: 'gpt-6.1-terra' } : { on: on(), receiving: false, ended: null } }));

/** The page with `id` saved as the collaboration model. */
const drawPicked = async (id: string) => {
  const native = await demoNative();
  render(<SettingsHost native={{ ...native, saved: { ...native.saved, liveModel: id } }}><LiveScreen /></SettingsHost>);
};

it('keeps its own key: never shown, sent only to /live/key, and removed only after a confirm', async () => {
  await drawPicked('key/gpt-6.1-terra');
  const input = () => screen.getByLabelText('OpenAI API Key', { selector: 'input' });
  await waitFor(() => expect(isDisabled(input())).toBe(false));
  expect(input().getAttribute('type')).toBe('password');
  expect(isDisabled(button('开始协作'))).toBe(true);
  fireEvent.change(input(), { target: { value: ' mock-1 ' } });
  await click(button('保存'));
  await screen.findByRole('button', { name: '替换' });
  expect(document.body.innerHTML).not.toContain('mock-1');
  await click(button('移除'));
  const posts = () => request.mock.calls.filter(([method]) => method === 'POST').map((c) => [c[1], c[2]]);
  expect(posts()).toEqual([['/live/key', { api_key: 'mock-1' }]]);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '移除' }));
  expect(posts().slice(1)).toEqual([['/live/key', { clear_key: true }]]);
  await waitFor(() => expect(isDisabled(button('开始协作'))).toBe(true));
});

it('keeps the choice of unlimited empty rounds instead of displaying the default again', async () => {
  const native = await demoNative();
  render(<SettingsHost native={{ ...native, saved: { ...native.saved, liveStallCount: 0 } }}><LiveScreen /></SettingsHost>);
  expect((await screen.findByRole('spinbutton', { name: '连续无进展的轮数' }) as HTMLInputElement).value).toBe('0');
});

it('a jump from the settings search finds each of its rows', () => {
  draw();
  for (const id of ['liveModel', 'liveAppearance', 'liveScope', 'liveOpenMic', 'liveResponseSeconds', 'liveStallCount']) expect(document.querySelector(`[data-nav-target="set-${id}"]`)?.id).toBe(`set-${id}`);
});

it('says why the model and the look of the notes stay as they are while it runs', async () => {
  keyed(() => true);
  draw();
  await screen.findByRole('button', { name: '结束协作' });
  for (const held of [button('协作模型'), screen.getByRole('radiogroup', { name: '桌面说明风格' })]) expect([isDisabled(held), whyOff(held)]).toEqual([true, '请先结束当前协作。']);
});

it('starts on the AI engine\'s OpenAI key, says so, and still takes a key of its own', async () => {
  request.mockImplementation(async (_, path) => ({ status: 200, body: path === '/live/key' ? { has_key: false, shared: true, payer: 'key', model: 'gpt-6.1-terra' } : { on: false, receiving: false, ended: null } }));
  draw();
  await screen.findByText('正在使用「AI 引擎」里的 OpenAI 密钥，也可以给协作单独填一个。');
  expect(isDisabled(button('开始协作'))).toBe(false);
  expect(isDisabled(screen.getByLabelText('OpenAI API Key', { selector: 'input' }))).toBe(false);
});

const ACCOUNTS: LiveModelsResponse['accounts'] = [{ account: 'claude', models: [{ id: 'claude/sonnet', name: 'Claude Sonnet' }, { id: 'claude/opus', name: 'Claude Opus' }], error: null },
  { account: 'chatgpt', models: [{ id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' }], error: null },
  { account: 'key', models: [{ id: 'key/gpt-6.1-terra', name: 'GPT-6.1 Terra' }], error: null }];
/** agentd with a key saved and `serves` in place of it. */
const signedIn = (serves: object, accounts = ACCOUNTS) => request.mockImplementation(async (_, path) => ({ status: 200,
  body: path === '/live/key' ? { has_key: true, shared: true, ...serves } : path === '/live/models' ? { accounts } : { on: false, receiving: false, ended: null } }));

it('offers the models of every signed-in account, and says which one serves and where the picture goes', async () => {
  const native = await demoNative();
  signedIn({ payer: 'claude', model: 'sonnet' });
  render(<SettingsHost native={native}><LiveScreen /></SettingsHost>);
  await screen.findByText(/发给 Anthropic.*用量算在 Claude 订阅里/);
  expect(screen.queryByText('OpenAI API Key')).toBeNull();
  expect(isDisabled(button('开始协作'))).toBe(false);
  await click(await screen.findByRole('button', { name: '协作模型' }));
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['自动（Claude Sonnet）', 'Claude Sonnet', 'Claude Opus', 'GPT-6.1 Terra', 'GPT-6.1 Terra（API Key）']);
});

it('says that Claude on an API key is billed by use, and names the missing key', async () => {
  const native = await demoNative();
  signedIn({ payer: 'claude_key', model: 'sonnet' });
  const { unmount, rerender } = render(<SettingsHost native={native}><LiveScreen /></SettingsHost>);
  await screen.findByText('自动（Claude Sonnet）');
  expect(screen.queryByText(/发给 Anthropic/), 'where the key goes is not read yet').toBeNull();
  const relay = { ...MODELS, backends: { ...MODELS.backends, anthropic: { ...MODELS.backends.anthropic, base_url: 'https://relay.example' } } };
  rerender(<SettingsHost native={native} models={relay}><LiveScreen /></SettingsHost>);
  await screen.findByText(/发给 relay.example.*按用量计费/);
  rerender(<SettingsHost native={native} models={MODELS}><LiveScreen /></SettingsHost>);
  await screen.findByText(/发给 Anthropic.*按用量计费/);
  await screen.findByText('自动（Claude Sonnet）');
  expect(screen.queryByText('OpenAI API Key')).toBeNull();
  // Another account may be picked by now: no start until it is read who is paid.
  expect(isDisabled(button('开始协作'))).toBe(false);
  request.mockImplementation(() => new Promise(() => {}));
  rerender(<SettingsHost native={native} models={MODELS} runtime={runtimeView({ ...WIRE_RUNTIME })}><LiveScreen /></SettingsHost>);
  await waitFor(() => expect(isDisabled(button('开始协作'))).toBe(true));
  unmount();
  signedIn({ payer: null, model: null }, [{ account: 'claude', models: [], error: 'key_missing' }, ACCOUNTS[2]!]);
  await drawPicked('');
  await screen.findByText(/现在用不了的账号：Claude（没有填写 API Key）。/);
});

it('greys out an account that cannot serve with the reason, and says it in the row, with the way to sign in, only while nothing serves', async () => {
  const out: LiveModelsResponse['accounts'] = [{ account: 'claude', models: [], error: 'auth_required' }, { account: 'chatgpt', models: [], error: 'runtime_unavailable' }, ACCOUNTS[2]!];
  signedIn({ payer: 'key', model: 'gpt-6.1-terra' }, out);
  await drawPicked('');
  await screen.findByText('自动（GPT-6.1 Terra）');
  await click(button('协作模型'));
  expect(screen.getAllByRole('option').map((o) => [o.textContent, o.getAttribute('aria-disabled')])).toEqual([
    ['自动（GPT-6.1 Terra）', null], ['GPT-6.1 Terra（API Key）', null], ['Claude（Claude Code 未登录）', 'true'], ['ChatGPT（没有安装 Codex）', 'true']]);
  expect(screen.queryByText(/现在用不了的账号/)).toBeNull();
  cleanup();
  signedIn({ has_key: false, shared: false, payer: null, model: null }, out);
  const goRow = vi.fn();
  render(<SettingsHost native={await demoNative()} goRow={goRow}><LiveScreen /></SettingsHost>);
  await screen.findByText(/现在用不了的账号：Claude（Claude Code 未登录）、ChatGPT（没有安装 Codex）。/);
  await click(button('前往 AI 引擎'));
  expect(goRow).toHaveBeenCalledWith('kcur');
});

it('does not call an account signed out that is signed in without a subscription', async () => {
  signedIn({ payer: null, model: null }, [{ account: 'claude', models: [], error: 'plan_required' }, ACCOUNTS[1]!, ACCOUNTS[2]!]);
  await drawPicked('claude/sonnet');
  await screen.findByText(/现在用不了的账号：Claude（Claude Code 没有用订阅登录）。/);
  expect(screen.queryByText(/没有登录提供这个模型的账号/)).toBeNull();
});

it('asks for a key only once a model that runs on one is picked', async () => {
  signedIn({ has_key: false, shared: false, payer: null, model: null });
  await drawPicked('key/gpt-6.1-terra');
  await screen.findByText(/所选模型用 OpenAI API Key 连接，按用量计费/);
  expect(screen.getAllByText(/所选模型需要 OpenAI API Key/).length).toBeGreaterThan(0);
  expect(isDisabled(button('开始协作'))).toBe(true);
});

it('says so, and does not start, when no account offers the picked model any more', async () => {
  signedIn({ payer: null, model: null }, []);
  await drawPicked('claude/opus');
  await screen.findByText(/没有登录提供这个模型的账号/);
  expect(isDisabled(button('开始协作'))).toBe(true);
});

it('runs on the chat\'s model without an account or a key, and names it where the picture goes', async () => {
  signedIn({ has_key: false, shared: false, payer: 'chat', model: null }, []);
  draw();
  await screen.findByText(/画面发给 对话用的模型/);
  expect(isDisabled(button('开始协作'))).toBe(false);
  expect(screen.queryByText('OpenAI API Key')).toBeNull();
  expect(screen.queryByText(/发给 OpenAI/)).toBeNull();
});

it('starts and stops through the host, and a start stopped while pending does not show as sharing when it returns', async () => {
  let on = false;
  let release = () => {};
  keyed(() => on);
  const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockImplementation((_, arg) =>
    arg === 'stop' ? Promise.resolve() : new Promise<void>((resolve) => { release = () => { on = true; resolve(); }; }));
  draw();
  await screen.findByRole('button', { name: '替换' });
  await click(button('开始协作'));
  await click(button('结束协作'));
  expect(action.mock.calls).toEqual([['collaborate', 'start'], ['collaborate', 'stop']]);
  await act(async () => release());
  expect(button('开始协作')).toBeTruthy();
});

it('keeps 结束协作 when the stop returned but sharing is still on', async () => {
  keyed(() => true);
  vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue(undefined);
  draw();
  await screen.findByRole('button', { name: '替换' });
  await click(button('结束协作'));
  expect(button('结束协作')).toBeTruthy();
});

it('names the background service, not its own switch, while the service is off', () => {
  render(<SettingsHost agentdOff><LiveScreen /></SettingsHost>);
  expect(screen.getAllByText('后台服务未运行').length).toBeGreaterThan(0);
  expect(screen.queryByText('请先开启实时桌面协作。')).toBeNull();
});

it('blames no account while the service that read them is off', async () => {
  signedIn({ payer: 'claude', model: 'sonnet' }, [ACCOUNTS[0]!, { account: 'chatgpt', models: [], error: 'runtime_unavailable' }, ACCOUNTS[2]!]);
  const { rerender } = render(<SettingsHost><LiveScreen /></SettingsHost>);
  await screen.findByText('自动（Claude Sonnet）');
  rerender(<SettingsHost agentdOff><LiveScreen /></SettingsHost>);
  expect(screen.getAllByText('后台服务未运行').length).toBeGreaterThan(0);
  expect(screen.queryByText(/现在用不了的账号/)).toBeNull();
});
