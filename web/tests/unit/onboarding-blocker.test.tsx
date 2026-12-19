// First-run guide: what holds 下一步 on 对话, where its jumps lead, and 声音 without a voice service.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
import { WIRE_TTS } from '../../src/mock/fixtures/wire/system';

/** `key`/`model`: DeepSeek's saved key and model; `testOk`: what POST /model/test answers; `voiceNone`: /diag/state has no voice service;
 *  `unread`: GET /model/settings fails. */
function install(opts: { key?: boolean; model?: string; testOk?: boolean; voiceNone?: boolean; noPtt?: boolean; unread?: boolean } = {}) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  const deepseek = { ...MODELS, provider: 'deepseek', backends: { ...MODELS.backends, deepseek: { ...MODELS.backends.deepseek, has_key: opts.key ?? true, model: opts.model ?? '' } } };
  const agentd = {
    ...fake.agentd,
    request: ((method, path, body) => {
      if (path === '/model/settings' && opts.unread) return Promise.resolve({ status: 500, body: null, error: { code: 'internal', detail: 'internal' } });
      if (path === '/model/settings') return Promise.resolve({ status: 200, body: deepseek });
      if (path === '/model/test' && opts.testOk === false)
        return Promise.resolve({ status: 200, body: { ok: false, kernel: 'pi', provider: null, model: '', elapsed_ms: 0, tokens: null, cost_usd: null } });
      if (path === '/diag/state' && opts.voiceNone)
        return fake.agentd.request(method, path, body).then((r) => {
          const d = r.body as { connections: Record<string, unknown> };
          return { ...r, body: { ...d, connections: { ...d.connections, tts: WIRE_TTS.off } } };
        });
      return fake.agentd.request(method, path, body);
    }) as AgenticComplexBridge['agentd']['request'],
  };
  const permissions = { ...fake.permissions, status: async () => ({ ...(await fake.permissions.status()), microphone: 'denied' as const }) };
  const capabilities = opts.noPtt ? { ...fake.capabilities, helperPushToTalk: false } : fake.capabilities;
  window.agenticComplex = { ...fake, agentd, permissions, capabilities };
}

function mount() {
  const root = createRootRoute({ component: OnboardingPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />);
}

const guide = () => document.querySelector('[data-page="onboarding"]') as HTMLElement;
const step = () => guide()?.getAttribute('data-step');
const bar = () => within(screen.getByRole('group', { name: '首次设置操作' }));
const next = () => bar().getByRole('button', { name: '下一步' });

const STEP_NAME = { 2: '对话', 3: '声音', 4: '完成' } as const;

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

  it('no key: the model row says nothing about the model; 下一步 stays open', async () => {
    install({ key: false, model: 'deepseek-flash' });
    mount();
    await toStep(2);
    await screen.findByRole('switch', { name: 'AI 对话' });
    expect(next()).toHaveProperty('disabled', false);
    expect(document.querySelector('[data-row="chatModel"]')?.textContent).not.toContain('尚未选择模型');
  });
});

describe('onboarding completion', () => {
  it('a saved key without a model says 尚未选择模型, not 未连接账号', async () => {
    install({ key: true, model: '' });
    mount();
    await toStep(4);
    await waitFor(() => expect(guide().textContent).toContain('尚未选择模型'));
    expect(guide().textContent).not.toContain('未连接账号');
  });

  it('a failed connection test says 连接测试未通过', async () => {
    install({ key: true, model: 'deepseek-flash', testOk: false });
    mount();
    await toStep(2);
    const test = await screen.findByRole('button', { name: '测试' });
    await waitFor(() => expect(test).toHaveProperty('disabled', false));
    fireEvent.click(test);
    await screen.findByText('连接失败：模型未响应');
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

  it('no key still says 未连接账号', async () => {
    install({ key: false, model: 'deepseek-flash' });
    mount();
    await toStep(4);
    await waitFor(() => expect(guide().textContent).toContain('未连接账号'));
  });
});

describe('onboarding jumps', () => {
  it('draws no ✕ permission button that would lead nowhere on 对话', async () => {
    install();
    mount();
    await toStep(2);
    await screen.findByRole('switch', { name: 'AI 对话' });
    expect(guide().querySelector('[data-miss]')).toBeNull();
  });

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
});

describe('onboarding voice without a service', () => {
  it('says why replies are not read out once, beside 语音合成, not again on 语音输出', async () => {
    install({ voiceNone: true });
    mount();
    await toStep(3);
    const tts = await waitFor(() => document.querySelector('[data-row="tts"]') as HTMLElement);
    await waitFor(() => expect(tts.textContent).toContain('不支持：口型同步接口未填写地址'));
    expect(document.querySelector('[data-row="mute"]')?.textContent).not.toContain('不支持：口型同步接口未填写地址');
    expect(document.querySelector('[data-row="ttsToken"]')).toBeNull();
  });
});
