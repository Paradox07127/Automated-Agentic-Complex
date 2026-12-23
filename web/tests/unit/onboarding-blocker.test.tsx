// First-run guide: what holds 下一步 on AI 引擎, what 完成 says about the account, and where its jumps lead.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
import { ToastHost } from '../../src/shell/toast';

/** `key`/`model`: DeepSeek's saved key and model; `testOk`: what POST /model/test answers; `unread`: GET /model/settings fails; `unreachable`: POST
 *  /model/catalog cannot reach the service; `signIn`: a ChatGPT sign-in is running at the first read and has ended with that error at the next. */
function install(opts: { key?: boolean; model?: string; testOk?: boolean; noPtt?: boolean; unread?: boolean; permsUnsupported?: boolean; unreachable?: boolean; signIn?: string | null } = {}) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  const deepseek = { ...MODELS, provider: 'deepseek', backends: { ...MODELS.backends, deepseek: { ...MODELS.backends.deepseek, has_key: opts.key ?? true, model: opts.model ?? '' } } };
  let signInReads = 0;
  const agentd = {
    ...fake.agentd,
    request: ((method, path, body) => {
      if (path === '/model/settings' && opts.signIn !== undefined) {
        const pending = signInReads++ === 0;
        return Promise.resolve({ status: 200, body: { ...MODELS, provider: 'chatgpt', chatgpt: { ...MODELS.chatgpt, pending, error: pending ? null : opts.signIn } } });
      }
      if (path === '/model/settings' && opts.unread) return Promise.resolve({ status: 500, body: null, error: { code: 'internal', detail: 'internal' } });
      if (path === '/model/settings') return Promise.resolve({ status: 200, body: deepseek });
      if (path === '/model/catalog' && opts.unreachable)
        return Promise.resolve({ status: 502, body: null, error: { code: 'provider_unreachable', detail: 'GET https://api.deepseek.com/models: ConnectError' } });
      if (path === '/model/test' && opts.testOk === false)
        return Promise.resolve({ status: 200, body: { ok: false, kernel: 'pi', provider: null, model: '', elapsed_ms: 0, tokens: null, cost_usd: null } });
      return fake.agentd.request(method, path, body);
    }) as AgenticComplexBridge['agentd']['request'],
  };
  const permissions = {
    ...fake.permissions,
    status: async () => ({ ...(await fake.permissions.status()), ...(opts.permsUnsupported ? { microphone: 'unsupported' as const, inputMonitoring: 'unsupported' as const } : { microphone: 'denied' as const }) }),
  };
  const capabilities = opts.noPtt ? { ...fake.capabilities, helperPushToTalk: false } : fake.capabilities;
  window.agenticComplex = { ...fake, agentd, permissions, capabilities };
}

/** `toasts`: with the shell's toast queue, where the guide's notices show. */
function mount(toasts = false) {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<>{toasts && <ToastHost />}<RouterProvider router={router} /></>);
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const step = () => guide()?.getAttribute('data-step');
const bar = () => within(screen.getByRole('group', { name: '首次设置操作' }));
const next = () => bar().getByRole('button', { name: '下一步' });

const STEP_NAME = { 2: 'AI 引擎', 3: '声音', 4: '完成' } as const;

async function toStep(n: 2 | 3 | 4) {
  await screen.findByRole('radiogroup', { name: '角色名册' });
  fireEvent.click(screen.getByRole('tab', { name: `0${n} ${STEP_NAME[n]}` }));
  await waitFor(() => expect(step()).toBe(String(n)));
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('onboarding blocker', () => {
  it('a saved key without a model says 尚未选择模型 on the model row; 下一步 stays open', async () => {
    install({ key: true, model: '' });
    mount();
    await toStep(2);
    const row = await waitFor(() => document.querySelector('[data-row="chatModel"]') as HTMLElement);
    await waitFor(() => expect(row.textContent).toContain('尚未选择模型'));
    expect(next()).toHaveProperty('disabled', false);
  });

  it('a model service out of reach says so with its reason on the model row and on 完成, not 尚未选择模型', async () => {
    install({ key: true, model: '', unreachable: true });
    mount();
    await toStep(2);
    const row = await waitFor(() => document.querySelector('[data-row="chatModel"]') as HTMLElement);
    await waitFor(() => expect(row.textContent).toContain('未能读取模型列表，可手动填写模型 ID：无法连接模型服务'));
    expect(row.textContent).not.toContain('尚未选择模型');
    expect(row.textContent).not.toContain('ConnectError');
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    await waitFor(() => expect(step()).toBe('4'));
    expect(guide().textContent).toContain('无法连接模型服务');
    expect(guide().textContent).not.toContain('尚未选择模型');
  });
});

describe('onboarding sign-in', () => {
  it('a ChatGPT sign-in that timed out says so on AI 引擎 and that it can be tried again', async () => {
    install({ signIn: 'sign_in_expired' });
    mount(true);
    await toStep(2);
    await screen.findByText('ChatGPT 登录在 3 分钟内没有完成，已失效，账号未连接。可以重新连接再试', undefined, { timeout: 4000 });
  });

  it('a ChatGPT sign-in canceled says so on AI 引擎 and that it can be tried again', async () => {
    install({ signIn: null });
    mount(true);
    await toStep(2);
    await screen.findByText('已取消 ChatGPT 登录，账号未连接。可以重新连接再试', undefined, { timeout: 4000 });
  });
});

describe('onboarding completion', () => {
  it('a failed connection test says 连接测试未通过', async () => {
    install({ key: true, model: 'deepseek-flash', testOk: false });
    mount();
    await toStep(2);
    const test = await screen.findByRole('button', { name: '测试' });
    await waitFor(() => expect(test).toHaveProperty('disabled', false));
    fireEvent.click(test);
    await screen.findByText('连接失败：模型没有给出回复。请检查网络、API Key 和模型名称后重试');
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    await waitFor(() => expect(step()).toBe('4'));
    expect(guide().textContent).toContain('连接测试未通过');
    expect(guide().textContent).not.toContain('未连接账号');
  });

  it('unreadable account settings say so, not 未连接账号', async () => {
    install({ unread: true });
    mount();
    await toStep(4);
    await waitFor(() => expect(guide().textContent).toContain('未能读取账号配置'));
    expect(guide().textContent).not.toContain('未连接账号');
  });
});

describe('onboarding jumps', () => {
  it('查看系统权限 on a row the helper cannot run brings the guide permission rows into view', async () => {
    install({ noPtt: true });
    mount();
    await toStep(3);
    await screen.findByRole('group', { name: '麦克风与语音识别' });
    const seen = vi.fn();
    (document.querySelector('[data-row="microphone"]') as HTMLElement).scrollIntoView = seen;
    fireEvent.click(await screen.findByRole('button', { name: /查看系统权限/ }));
    await waitFor(() => expect(seen).toHaveBeenCalled());
  });

  it('a jump that finds no permission row is dropped, not carried to a later visit of 声音', async () => {
    const opts = { noPtt: true, permsUnsupported: true };
    install(opts);
    mount();
    await toStep(3);
    fireEvent.click(await screen.findByRole('button', { name: /查看系统权限/ }));
    fireEvent.click(screen.getByRole('tab', { name: '04 完成' }));
    await waitFor(() => expect(step()).toBe('4'));
    opts.permsUnsupported = false;
    act(() => void window.dispatchEvent(new Event('focus')));
    const seen = vi.fn();
    Element.prototype.scrollIntoView = seen;
    fireEvent.click(screen.getByRole('tab', { name: '03 声音' }));
    await screen.findByRole('group', { name: '麦克风与语音识别' });
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    expect(seen).not.toHaveBeenCalled();
  });
});
