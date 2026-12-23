import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import i18n from '../../src/i18n';
import type { MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { OPEN_HELP } from '../../src/features/help';
import { ChatPage } from '../../src/pages/chat/Page';
import { setDevMode } from '../../src/shell/devMode';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.removeItem('ef.devMode');
});

/** A fake bridge whose sends answer `line-n` / `run-n`; `emit` plays a feed event. */
function bridge() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  let n = 0;
  const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: () => (++n, { status: 202, body: { line_id: `line-${n}`, generation: 43, run_id: `run-${n}`, runtime: 'codex' } }) };
  const base = createFakeBridge({ surface: 'main', still: true, routes: [say] });
  let onEvent: ((e: StreamEvent) => void) | null = null;
  window.agenticComplex = { ...base, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
  return (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) }));
}

async function mount() {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(thread).findByText('按项目分组，不要按日期。');
  return thread;
}

async function send(thread: HTMLElement, text: string, n: number) {
  fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: text } });
  fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
  await waitFor(() => expect(thread.querySelector(`[data-live="line-${n}"]`)).toBeTruthy());
  return thread.querySelector<HTMLElement>(`[data-live="line-${n}"]`)!;
}

/** `/trace/turns` rows giving each turn's settled state (turn.settled `state`). */
const traced = (states: Record<string, string>): MockRoute => ({ method: 'GET', path: '/trace/turns', handler: () => ({ status: 200, body: { turns: Object.entries(states).map(([turn_id, turn_state]) => ({
  trace_id: `tr-${turn_id}`, turn_id, source: 'text', head: null, len: null, producers: ['agentd'], started_at: new Date(NOW - 60_000).toISOString(), result: 'ok',
  duration_ms: 2000, provider: null, account_label: null, model: null, error_code: null, turn_state, turn_outcome: null, conversation_id: C1,
})) } }) });

/** The run's failed `agent_run` (classify_failure() fields), then the line's final with its error. */
function fail(emit: ReturnType<typeof bridge>, n: number, error: string, failure: { code: string; retryable: boolean; public_message: string; detail?: string }) {
  emit('agent_run', { run_id: `run-${n}`, phase: 'failed', conversation_id: C1, work_kind: 'foreground', error, ...failure });
  emit('line', { line_id: `line-${n}`, text_delta: '', final: true, conversation_id: C1, run_id: `run-${n}`, error, cancelled: false });
}

describe('a failed chat turn says why and what to do next', () => {
  it('auth_expired, quota_exhausted and network each show their reason and the matching control', async () => {
    const emit = bridge();
    const thread = await mount();
    const auth = await send(thread, '第一句', 1);
    fail(emit, 1, 'auth_expired', { code: 'auth_expired', retryable: false, public_message: '登录已过期，请重新登录。' });
    const quota = await send(thread, '第二句', 2);
    fail(emit, 2, 'quota_exhausted', { code: 'quota_exhausted', retryable: false, public_message: '模型账号余额不足或额度已用完，请充值或换个账号。' });
    const net = await send(thread, '第三句', 3);
    fail(emit, 3, 'network', { code: 'network', retryable: true, public_message: '连接服务失败，请稍后重试。' });

    expect(await within(auth).findByText(/对话用的模型账号登录已过期，在设置的「AI 引擎」页重新登录后再试/)).toBeTruthy();
    expect(within(quota).getByText(/模型账号余额不足或可用额度已经用完，去模型服务那边充值或换个账号，再到设置的「AI 引擎」页重新检测/)).toBeTruthy();
    expect(within(net).getByText(/连不上需要的网络服务，检查网络和系统的代理设置后重试/)).toBeTruthy();
    for (const row of [auth, quota, net]) expect(within(row).queryByText(/未返回回复/)).toBeNull();

    expect(within(quota).queryByRole('button', { name: '前往登录' })).toBeNull();
    expect(within(net).queryByRole('button', { name: '前往登录' })).toBeNull();
    expect(within(net).queryByRole('button', { name: '查看用量' })).toBeNull();
    fireEvent.click(within(auth).getByRole('button', { name: '前往登录' }));
    expect(window.location.hash).toContain('/settings?group=kernel');
    fireEvent.click(within(quota).getByRole('button', { name: '查看用量' }));
    expect(window.location.hash).toContain('/settings?group=kernel&item=capUsd');
  });

  it('a rejected API key says so, offers the key row and keeps the service text folded under 详情', async () => {
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    const cause = 'xiaomi/mimo-v2.6-flash via https://api.xiaomimimo.com/v1: 401: {"error":"Invalid API Key"}';
    fail(emit, 1, 'model_error', { code: 'credentials_rejected', retryable: false, public_message: '-', detail: cause });
    expect(await within(row).findByText(/模型服务不接受当前的 API Key/)).toBeTruthy();
    expect(within(row).queryByText(cause)).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '详情' }));
    expect(within(row).getByText(cause)).toBeTruthy();
    expect(within(row).queryByText(/登录已过期/)).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '检查 API Key' }));
    expect(window.location.hash).toContain('item=apikey');
  });

  it('a failed turn read back from the conversation shows its logged reason, next step and the service text under 详情', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const at = NOW / 1000 - 60;
    const turn = { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1 };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { ...turn, turn_id: 'line-old', user_text: '早上好', reply: '', state: 'failed' },
      { ...turn, id: 2, event_id: 'e2', turn_id: 'line-quiet', user_text: '在吗', reply: '', state: 'failed' },
    ] } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored] });
    const cause = 'xiaomi/mimo-v2.6-flash via https://api.xiaomimimo.com/v1: 401: {"error":"Invalid API Key"}';
    const record = { source: 'agentd' as const, component: 'provider', message: 'text turn failed', trace_id: null, req: null, count: 1 };
    const errors = async () => ({ records: [
      { ...record, at: NOW - 70_000, code: 'network', detail: 'older', turn_id: 'line-old' },
      { ...record, at: NOW - 60_000, code: 'credentials_rejected', detail: cause, turn_id: 'line-old' },
    ] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&turn=line-old'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    expect(await within(thread).findByText(/模型服务不接受当前的 API Key/)).toBeTruthy();
    expect(within(thread).queryByText(cause)).toBeNull();
    fireEvent.click(within(thread).getByRole('button', { name: '详情' }));
    expect(within(thread).getByText(cause)).toBeTruthy();
    expect(within(thread).queryByText('older')).toBeNull();
    // A failed turn the log no longer has still says what happened and what to do.
    expect(within(thread).getByText(/这次没有回复完/)).toBeTruthy();
    expect(within(thread).queryByText(/■ 失败/)).toBeNull();
    fireEvent.click(within(thread).getByRole('button', { name: '检查 API Key' }));
    expect(window.location.hash).toContain('item=apikey');
  });

  it('a failed line read back before the error log has its record keeps its own reason, never the unknown-cause one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    let ended = false;
    const at = NOW / 1000 - 5;
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: ended ? [
      { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, turn_id: 'line-1', user_text: '你好', reply: '', state: 'failed' },
    ] : [] } }) };
    const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 202, body: { line_id: 'line-1', generation: 43, run_id: 'run-1', runtime: 'codex' } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored, say] });
    let onEvent: ((e: StreamEvent) => void) | null = null;
    // agentd writes the turn's error record after the line ends: the first reads of the log do not have it yet.
    window.agenticComplex = { ...base, logs: { ...base.logs, errors: async () => ({ records: [] }) }, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
    const emit = (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) }));
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    const unknown = /这次没有回复完，模型服务也没有给出/;
    let seen = false;
    const watch = new MutationObserver(() => (seen ||= unknown.test(thread.textContent ?? '')));
    watch.observe(thread, { subtree: true, childList: true, characterData: true });
    await within(thread).findByRole('textbox', { name: '消息' });
    await send(thread, '你好', 1);
    ended = true;
    fail(emit, 1, 'network', { code: 'network', retryable: true, public_message: '-' });
    await waitFor(() => expect(thread.querySelector('[data-live="line-1"]')).toBeNull());
    expect(await within(thread).findByText(/连不上需要的网络服务/)).toBeTruthy();
    watch.disconnect();
    expect(seen).toBe(false);
  });

  it('a line whose local model service is off offers the same keys live and once its turn is read back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    let ended = false;
    const at = NOW / 1000 - 5;
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: ended ? [
      { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, turn_id: 'line-1', user_text: '你好', reply: '', state: 'failed' },
    ] : [] } }) };
    const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 202, body: { line_id: 'line-1', generation: 43, run_id: 'run-1', runtime: 'codex' } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored, say] });
    let onEvent: ((e: StreamEvent) => void) | null = null;
    const record = { source: 'agentd' as const, component: 'provider', message: 'text turn failed', trace_id: null, req: null, count: 1, at: NOW, code: 'local_model_offline', detail: null, turn_id: 'line-1' };
    window.agenticComplex = { ...base, logs: { ...base.logs, errors: async () => ({ records: ended ? [record] : [] }) }, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
    const emit = (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) }));
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByRole('textbox', { name: '消息' });
    const row = await send(thread, '你好', 1);
    fail(emit, 1, 'model_error', { code: 'local_model_offline', retryable: false, public_message: '-' });
    await within(row).findByText(/本机的模型服务没有运行/);
    const keys = (el: HTMLElement) => within(el).getAllByRole('button').map((b) => b.textContent);
    const live = keys(row);
    ended = true;
    emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: 'model_error', cancelled: false });
    await waitFor(() => expect(thread.querySelector('[data-live="line-1"]')).toBeNull());
    const read = (await within(thread).findByText(/本机的模型服务没有运行/)).closest('p')!;
    expect(keys(read)).toEqual(live);
  });

  it('a failed line sent again with success offers no 重试 any more', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const at = NOW / 1000 - 60;
    const turn = { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, user_text: '讲个长故事' };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { ...turn, turn_id: 'line-cut', reply: '', state: 'failed' },
      { ...turn, id: 3, event_id: 'e3', started_at: at + 10, ended_at: at + 12, turn_id: 'line-new', reply: '从前有座山。', state: 'completed' },
    ] } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored] });
    const errors = async () => ({ records: [{ source: 'agentd' as const, component: 'agentd', message: 'text turn failed', trace_id: null, req: null, count: 1, at: NOW - 60_000, code: 'restarted_mid_reply', detail: null, turn_id: 'line-cut' }] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByText('从前有座山。');
    expect(await within(thread).findByText(/回复写到一半时程序重新启动了/)).toBeTruthy();
    expect(within(thread).queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('a reply cut off by the background service stopping ends at once with 重试, and the page says when the service restarts', async () => {
    const emit = bridge();
    const native = window.agenticComplex!;
    const pushes: Array<(s: RuntimeSnapshot) => void> = [];
    window.agenticComplex = { ...native, app: { ...native.app, onRuntime: (cb) => (pushes.push(cb), () => {}) } };
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    emit('line', { line_id: 'line-1', text_delta: '半截回复', final: false, conversation_id: C1, run_id: 'run-1' });
    await within(row).findByText(/半截回复/);
    expect(row.querySelector('[aria-live="polite"]')).toBeTruthy();
    const snap = await native.app.runtime();
    const agentd = { ...snap.processes.agentd, state: 'backoff' as const, pid: null, backoff: 8, code: 'agentd_exit' };
    act(() => pushes.forEach((cb) => cb({ ...snap, processes: { ...snap.processes, agentd } })));
    expect(await within(row).findByText(/后台服务已停止，本轮回复未完成/)).toBeTruthy();
    expect(within(row).getByRole('button', { name: '重试' })).toBeTruthy();
    expect(row.querySelector('[aria-live="polite"]')).toBeNull();
    expect(within(thread).getByText(/后台服务已停止，约 8 秒后自动重启/)).toBeTruthy();
  });

  it('a stored turn whose model lacks tool calls, or whose local model service is off, leads to the settings row that fixes it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const at = NOW / 1000 - 60;
    const turn = { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'failed' };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { ...turn, turn_id: 'line-tools', user_text: '早上好' },
      { ...turn, id: 2, event_id: 'e2', turn_id: 'line-local', user_text: '在吗' },
    ] } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored] });
    const record = { source: 'agentd' as const, component: 'provider', message: 'text turn failed', trace_id: null, req: null, count: 1, detail: null };
    const errors = async () => ({ records: [
      { ...record, at: NOW - 60_000, code: 'model_tools_unsupported', turn_id: 'line-tools' },
      { ...record, at: NOW - 50_000, code: 'local_model_offline', turn_id: 'line-local' },
    ] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByText(/当前选的模型不支持工具调用/);
    fireEvent.click(within(thread).getByRole('button', { name: '换个模型' }));
    expect(window.location.hash).toContain('item=chatModel');
    fireEvent.click(within(thread).getByRole('button', { name: '去测试连接' }));
    expect(window.location.hash).toContain('item=mtest');
  });

  it('a reply that failed for a cause fixed in AI 引擎 links last to 排障’s 模型连不上, live and read back; a rate limit does not', async () => {
    const opened = vi.fn();
    const onOpen = (e: Event) => opened((e as CustomEvent).detail);
    window.addEventListener(OPEN_HELP, onOpen);
    onTestFinished(() => window.removeEventListener(OPEN_HELP, onOpen));
    const emit = bridge();
    const thread = await mount();
    const auth = await send(thread, '第一句', 1);
    fail(emit, 1, 'auth_expired', { code: 'auth_expired', retryable: false, public_message: '-' });
    const busy = await send(thread, '第二句', 2);
    fail(emit, 2, 'rate_limited', { code: 'rate_limited', retryable: true, public_message: '-' });
    const link = await within(auth).findByRole('button', { name: /排障/ });
    const keys = within(auth).getAllByRole('button');
    expect(keys[keys.length - 1]).toBe(link);
    fireEvent.click(link);
    expect(opened).toHaveBeenCalledWith({ entryId: 'model-offline' });
    expect(within(busy).queryByRole('button', { name: /排障/ })).toBeNull();
    cleanup();

    const at = NOW / 1000 - 60;
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'failed', turn_id: 'line-local', user_text: '在吗' },
    ] } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored] });
    const record = { source: 'agentd' as const, component: 'provider', message: 'text turn failed', trace_id: null, req: null, count: 1, detail: null };
    const errors = async () => ({ records: [{ ...record, at: NOW - 50_000, code: 'local_model_offline', turn_id: 'line-local' }] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const back = await screen.findByRole('region', { name: '消息' });
    await within(back).findByRole('button', { name: '去测试连接' });
    opened.mockClear();
    fireEvent.click(within(back).getByRole('button', { name: /排障/ }));
    expect(opened).toHaveBeenCalledWith({ entryId: 'model-offline' });
  });

  it('a failed turn read back from the conversation offers the retry its reason asks for', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const at = NOW / 1000 - 60;
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, turn_id: 'line-old', user_text: '早上好', reply: '', state: 'failed' },
      { id: 2, event_id: 'e2', source: 'proactive', character_id: 'aster', persona_revision: null, started_at: at + 10, ended_at: at + 12, conversation_id: C1, turn_id: 'line-cue', user_text: '<event kind="idle" at="x">\n她安静了一会儿\n</event>', reply: '', state: 'failed' },
    ] } }) };
    const said: unknown[] = [];
    const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: ({ body }) => (said.push(body), { status: 202, body: { line_id: 'line-1', generation: 43, run_id: 'run-1', runtime: 'codex' } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored, say] });
    const errors = async () => ({ records: [
      { source: 'agentd' as const, component: 'provider', message: 'text turn failed', trace_id: null, req: null, count: 1, at: NOW - 60_000, code: 'network', detail: null, turn_id: 'line-old' },
      { source: 'agentd' as const, component: 'provider', message: 'proactive turn failed', trace_id: null, req: null, count: 1, at: NOW - 50_000, code: 'network', detail: null, turn_id: 'line-cue' },
    ] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    // A proactive turn's user_text is her cue, not something he said: it has no 重试.
    expect(await within(thread).findAllByText(/连不上需要的网络服务，检查网络和系统的代理设置后重试/)).toHaveLength(2);
    expect(within(thread).getAllByRole('button', { name: '重试' })).toHaveLength(1);
    fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(said).toEqual([expect.objectContaining({ text: '早上好' })]));
  });

  it('重试 on a live failed line sends it once, however often it is clicked, and then leaves the row', async () => {
    const emit = bridge();
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const thread = await mount();
    const net = await send(thread, '第一句', 1);
    fail(emit, 1, 'network', { code: 'network', retryable: true, public_message: '连接服务失败，请稍后重试。' });
    const retry = await within(net).findByRole('button', { name: '重试' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(thread.querySelector('[data-live="line-2"]')).toBeTruthy());
    await waitFor(() => expect(within(net).queryByRole('button', { name: '重试' })).toBeNull());
    expect(request.mock.calls.filter(([m, p]) => m === 'POST' && String(p).endsWith('/messages'))).toHaveLength(2);
  });

  it('an unknown code says in the display language what the stored turn will say, never agentd’s Chinese public_message', async () => {
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    await act(() => i18n.changeLanguage('en'));
    try {
      fail(emit, 1, 'agent_run_failed', { code: 'unknown', retryable: false, public_message: '本次请求失败，请稍后再试。' });
      expect(await within(row).findByText(/The reply didn’t finish, and the model service gave no reason this app recognizes/)).toBeTruthy();
      expect(row.textContent).not.toContain('本次请求失败');
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
  });

  it('outside developer mode the model service’s raw text stays out of the failure line', async () => {
    setDevMode(false);
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    const cause = 'compatible/test-noquota via http://127.0.0.1:48931/v1: 429: {"message":"You exceeded your current quota"}';
    fail(emit, 1, 'quota_exhausted', { code: 'quota_exhausted', retryable: false, public_message: '-', detail: cause });
    expect(await within(row).findByText(/模型账号余额不足或可用额度已经用完/)).toBeTruthy();
    expect(within(row).queryByText(cause)).toBeNull();
  });

  it('a stored failed turn whose cause has no sentence says the reply did not finish and what to do, not a bare 失败', async () => {
    setDevMode(false);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const at = NOW / 1000 - 60;
    const turn = { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'failed' };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [{ ...turn, turn_id: 'line-garbled', user_text: '你好' }] } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [stored] });
    const detail = 'compatible/test-garbled via http://127.0.0.1:48931/v1: Error reading response: malformed server-sent event JSON.';
    const errors = async () => ({ records: [{ source: 'agentd' as const, component: 'agentd', message: 'text turn failed', trace_id: null, req: null, count: 1, at: NOW - 60_000, code: 'unknown', detail, turn_id: 'line-garbled' }] });
    window.agenticComplex = { ...base, logs: { ...base.logs, errors }, feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    expect(await within(thread).findByText(/这次没有回复完.*「设置 › AI 引擎」换个模型/)).toBeTruthy();
    expect(within(thread).queryByText(/■ 失败/)).toBeNull();
    expect(within(thread).queryByText(detail)).toBeNull();
  });

  it('a reply that ends with no words says the model returned nothing, live and read back', async () => {
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: null, cancelled: false });
    expect(await within(row).findByText(/模型这次没有返回任何内容/)).toBeTruthy();
    cleanup();

    const at = NOW / 1000 - 60;
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, turn_id: 'line-empty', user_text: '在吗', reply: '', state: 'completed' },
    ] } }) };
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true, routes: [stored, traced({ 'line-empty': 'completed' })] }), feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const stream = await screen.findByRole('region', { name: '消息' });
    await within(stream).findByText('在吗');
    expect(await within(stream).findByText(/模型这次没有返回任何内容/)).toBeTruthy();
  });

  it('a line that stops to ask the user a question is neither an empty reply nor a failure, live and read back', async () => {
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '整理费用，先问我用途', 1);
    emit('agent_run', { run_id: 'run-1', phase: 'waiting_user', conversation_id: C1, work_kind: 'foreground' });
    emit('line', { line_id: 'line-1', text_delta: '', final: true, conversation_id: C1, run_id: 'run-1', error: null, cancelled: false });
    expect(within(row).queryByText(/模型这次没有返回任何内容/)).toBeNull();
    expect(within(row).queryByText(/失败/)).toBeNull();
    cleanup();

    const at = NOW / 1000 - 60;
    const turn = { id: 1, event_id: 'e1', source: 'text', character_id: 'aster', persona_revision: null, started_at: at, ended_at: at + 2, conversation_id: C1, reply: '', state: 'completed' };
    const stored: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { before: null, turns: [
      { ...turn, turn_id: 'line-ask', user_text: '整理费用，先问我用途' },
      { ...turn, id: 2, event_id: 'e2', started_at: at + 10, ended_at: at + 12, turn_id: 'line-empty', user_text: '在吗' },
    ] } }) };
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true, routes: [stored, traced({ 'line-ask': 'waiting_user', 'line-empty': 'completed' })] }), feed: { subscribe: () => () => {} } };
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const stream = await screen.findByRole('region', { name: '消息' });
    await within(stream).findByText('整理费用，先问我用途');
    // The completed empty turn after it says so once the trace is read: only the question's turn stays without a note.
    expect(await within(stream).findAllByText(/模型这次没有返回任何内容/)).toHaveLength(1);
  });

  it('a failed line’s no-model code puts up no 无可用模型 strip while the chat route is ready', async () => {
    const emit = bridge();
    const thread = await mount();
    const row = await send(thread, '你好', 1);
    fail(emit, 1, 'credentials_rejected', { code: 'credentials_rejected', retryable: false, public_message: '-' });
    expect(await within(row).findByText(/模型服务不接受当前的 API Key/)).toBeTruthy();
    expect(within(thread).queryByText('无可用模型')).toBeNull();
  });
});
