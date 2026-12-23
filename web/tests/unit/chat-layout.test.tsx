import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import i18next from '../../src/i18n';
import type { MockRoute } from '../../src/mock';
import { at, NOW, WIRE_CONVERSATIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { MODELS } from '../../src/mock/fixtures/modelSettings';
import { ChatPage } from '../../src/pages/chat/Page';
import { SideMessage } from '../../src/pages/chat/SideMessage';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

// The run state is in the header, the task opens in the right column (not a Sheet), tool rows and the
// inline task are the prototype's own rows, and a page with no topic offers the input with example lines.

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

/** A native-like bridge serving the mock routes plus `routes`; the clock reads the fixtures' NOW. */
function bridgeWith(routes: MockRoute[]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
}

const idle: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: WIRE_CONVERSATIONS, busy: false } }) };

async function mountChat(search: string) {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('region', { name: '消息' });
}

async function mountDefault() {
  const thread = await mountChat('');
  await within(thread).findByText('按项目分组，不要按日期。');
  return thread;
}

describe('chat: read-only side answers', () => {
  it('turns 派发任务 off with its reason when her character is not on the desktop', () => {
    const queued = vi.fn();
    const side = render(
      <SideMessage at={at(14, 29, 44)} text="初步看是 10-27 那组改 HostLink 心跳超时的提交。" streaming roleName="祀" frontTitle="整理本周提交周报" onFront={() => {}} onQueue={queued} queueOff="角色不在桌面上" />,
    ).container.querySelector<HTMLElement>('[data-kind="side"]')!;
    const btn = within(side).getByRole('button', { name: /派发任务/ });
    fireEvent.click(btn);
    expect(queued).not.toHaveBeenCalled();
    expect(side.textContent).toContain('角色不在桌面上');
  });
});

describe('chat: kernel not ready', () => {
  it('after a native_login_required send, 重新检测 in the no-model notice rereads with refresh=1', async () => {
    const codex = WIRE_RUNTIME.installed_runtimes.find((r) => r.backend === 'codex')!;
    const loggedOut = { ...codex, authenticated: false };
    let loggedIn = true;
    bridgeWith([
      idle,
      {
        method: 'GET',
        path: '/character/runtime',
        handler: () => ({ status: 200, body: loggedIn ? WIRE_RUNTIME : { ...WIRE_RUNTIME, ready: false, error: 'native_login_required', selected_runtime: loggedOut, installed_runtimes: [WIRE_RUNTIME.installed_runtimes[0], loggedOut] } }),
      },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 503, body: { error: 'native_login_required', runtime: 'codex' } }) },
    ]);
    const spy = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const thread = await mountDefault();
    const input = within(thread).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    loggedIn = false;
    fireEvent.change(input, { target: { value: '在吗' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    const notice = (await within(thread).findByText(/尚无可用模型|无可用模型/)).closest<HTMLElement>('[role="status"]')!;
    expect(input.disabled).toBe(false);
    loggedIn = true;
    fireEvent.click(within(notice).getByRole('button', { name: '重新检测' }));
    await waitFor(() => expect(spy.mock.calls.some(([m, p]) => m === 'GET' && p === '/character/runtime?refresh=1')).toBe(true));
    // The failed line outlives the page; the next case starts without it.
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('a send refused for no model keeps the notice though the runtime reads ready, until the user’s own 重新检测 reads ready', async () => {
    bridgeWith([
      idle,
      { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: WIRE_RUNTIME }) },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 503, body: { error: 'no_llm' } }) },
    ]);
    const spy = vi.spyOn(window.agenticComplex!.agentd, 'request');
    const thread = await mountDefault();
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '在吗' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    const notice = (await within(thread).findByRole('button', { name: /前往配置/ })).closest<HTMLElement>('[role="status"]')!;
    // The page rereads the runtime by itself after a 503; that ready reading must not take the notice and its 前往配置 away.
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'GET' && String(p).startsWith('/character/runtime')).length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(within(thread).getByRole('button', { name: /前往配置/ })).toBeTruthy();
    fireEvent.click(within(notice).getByRole('button', { name: '重新检测' }));
    await waitFor(() => expect(within(thread).queryByRole('button', { name: /前往配置/ })).toBeNull());
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('a send refused for no model leaves the notice once a later line goes through with the runtime ready', async () => {
    let refused = true;
    bridgeWith([
      idle,
      { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: WIRE_RUNTIME }) },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => (refused ? { status: 503, body: { error: 'no_llm' } } : { status: 202, body: { line_id: 'line-ok', generation: 43, run_id: 'run-ok', runtime: 'codex' } }) },
    ]);
    const thread = await mountDefault();
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '在吗' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await within(thread).findByRole('button', { name: /前往配置/ });
    refused = false;
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '现在呢' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await waitFor(() => expect(thread.querySelector('[data-live="line-ok"]')).toBeTruthy());
    await waitFor(() => expect(within(thread).queryByRole('button', { name: /前往配置/ })).toBeNull());
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('a send Pi refused for want of a connection leaves the notice once another engine reads ready on the page again', async () => {
    let pi = true;
    bridgeWith([
      idle,
      { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: pi ? { ...WIRE_RUNTIME, backend: 'pi', ready: false, error: 'pi_connection_missing' } : WIRE_RUNTIME }) },
      { method: 'POST', path: '/conversations/:id/messages', handler: () => ({ status: 503, body: { error: 'pi_connection_missing', runtime: 'pi' } }) },
    ]);
    let thread = await mountDefault();
    fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '在吗' } });
    fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    await within(thread).findByText(/无可用模型/);
    pi = false;
    cleanup();
    thread = await mountDefault();
    await waitFor(() => expect(within(thread).queryByText(/无可用模型/)).toBeNull());
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('rereads an unready runtime on its own, so a kernel that was still starting clears its notice', async () => {
    let started = false;
    bridgeWith([
      idle,
      { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: started ? WIRE_RUNTIME : { ...WIRE_RUNTIME, ready: false } }) },
    ]);
    // This clock drives the reread interval; findBy* would wait on it too, so the page settles through advanceTimersByTimeAsync.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={createRouter({ routeTree: createRootRoute({ component: ChatPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) })} />
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
    const thread = screen.getByRole('region', { name: '消息' });
    expect(within(thread).getByText('AI 引擎未就绪')).toBeTruthy();
    started = true;
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(within(thread).queryByText('AI 引擎未就绪')).toBeNull();
  });

  const piRuntime = (error: string | null) => ({ ...WIRE_RUNTIME, backend: 'pi' as const, ready: false, error, selected_runtime: null });

  it('Pi without a model connection shows 未接入 over the input with its settings button', async () => {
    bridgeWith([idle, { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: piRuntime('pi_connection_missing') }) }]);
    const thread = await mountDefault();
    const notice = (await within(thread).findByText(/尚无可用模型|无可用模型/)).closest<HTMLElement>('[role="status"]')!;
    expect(notice.textContent).toContain('未接入');
    expect(within(notice).getByRole('button', { name: /前往配置/ })).toBeTruthy();
    expect(within(thread).queryByText('AI 引擎未就绪')).toBeNull();
  });

  it('Pi whose provider has no key names the provider and the signed-in engine to go back to, and 前往配置 lands on the key row', async () => {
    const models = { ...MODELS, backends: { ...MODELS.backends, anthropic: { ...MODELS.backends.anthropic, has_key: false } } };
    bridgeWith([idle, { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: piRuntime('pi_connection_missing') }) },
      { method: 'GET', path: '/model/settings', handler: () => ({ status: 200, body: models }) }]);
    const thread = await mountDefault();
    const notice = (await within(thread).findByText(/Anthropic API/)).closest<HTMLElement>('[role="status"]')!;
    expect(notice.textContent).toContain('API Key');
    expect(notice.textContent).toContain('Codex');
    fireEvent.click(within(notice).getByRole('button', { name: /前往配置/ }));
    expect(new URLSearchParams(window.location.hash.split('?')[1]).get('item')).toBe('apikey');
  });

  it('an unready kernel’s notice says why it is not ready', async () => {
    bridgeWith([idle, { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: piRuntime('missing_provider_api_key') }) }]);
    const thread = await mountDefault();
    const notice = (await within(thread).findByText('AI 引擎未就绪')).closest<HTMLElement>('[role="alert"]')!;
    expect(notice.textContent).toContain(i18next.t('domain:errorText.code.missing_provider_api_key'));
  });
});
