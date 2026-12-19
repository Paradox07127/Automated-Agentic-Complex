// The first-run surface must recover over its allowed diagnostics read.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { isDisabled } from './dom';

type Reply = AgentdResponse<unknown>;
type Reads = (index: number, next: () => Promise<Reply>) => Promise<Reply>;

// The top bar's background-service lamp shows only while the service is not ready.
const ok = undefined;
const offline = '后台服务未运行';
const restarting = '正在重启后台服务';
// The page hands the lamp to the shell's top; mounted without the shell, it stands in place.
const lamp = () => document.querySelector('[role="status"][aria-atomic="true"][title]')?.textContent?.trim();
const failure = (status: number, code: string): Reply => ({ status, body: null, error: { code, detail: code } });
const unavailable = () => Promise.resolve(failure(0, 'offline'));
// The guide polls diagnostics once a second on this clock; testing-library's waitFor would wait on it too, so reads settle through `advance`.
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function openGuide({ diag, models, restart = false }: { diag?: Reads; models?: Reads; restart?: boolean } = {}) {
  const fake = createFakeBridge({ surface: 'onboarding', still: true });
  const requests: string[] = [];
  const restricted: string[] = [];
  const denied = (op: string) => {
    restricted.push(op);
    return { code: 'op_not_allowed', detail: op };
  };
  const count = (method: string, path: string) => requests.filter((item) => item === `${method} ${path}`).length;
  const request = (async (method, path, body) => {
    requests.push(`${method} ${path}`);
    const next = () => fake.agentd.request(method, path, body);
    if (method === 'GET' && path === '/diag/state' && diag) return diag(count(method, path), next);
    if (method === 'GET' && path === '/model/settings' && models) return models(count(method, path), next);
    return next();
  }) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = {
    ...fake,
    agentd: { ...fake.agentd, request, connection: async () => { throw denied('agentd.connection'); } },
    settings: { ...fake.settings, save: async (changes) => ({ ...await fake.settings.save(changes), restart: restart ? 'backend' : 'none' }) },
  };
  const router = createRouter({
    routeTree: createRootRoute({ component: OnboardingPage }),
    history: createMemoryHistory({ initialEntries: ['/?still=1'] }),
  });
  const rendered = render(<RouterProvider router={router} />);
  return { count, restricted, unmount: rendered.unmount };
}

async function guide() {
  await advance(0);
  return screen.getByRole('group', { name: '首次设置操作' });
}
const testButton = () => screen.getByRole<HTMLButtonElement>('button', { name: '测试' });
/** 测试 is not drawn while the account rows are read-only: the notice takes its place. */
const noTest = () => screen.queryByRole('button', { name: '测试' }) === null;

async function openChat() {
  await advance(0);
  fireEvent.click(screen.getByRole('tab', { name: '02 对话' }));
  await advance(0);
}

const focus = () => { window.dispatchEvent(new FocusEvent('focus')); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('onboarding recovery contract', () => {
  it('keeps ordinary onboarding usable without changing bridge permissions or probing a model', async () => {
    const h = openGuide();
    await openChat();
    expect(lamp()).toBe(ok);
    expect(isDisabled(testButton())).toBe(false);
    expect(h.restricted).toEqual([]);
    expect(h.count('POST', '/model/test')).toBe(0);
  });

  it('recovers in the same window and rereads account settings without a click', async () => {
    let ready = false;
    const h = openGuide({ diag: (_index, next) => ready ? next() : unavailable(), models: (_index, next) => ready ? next() : unavailable() });
    await openChat();
    expect(noTest()).toBe(true);
    const before = h.count('GET', '/model/settings');
    ready = true;
    await advance(1000);
    expect(lamp()).toBe(ok);
    expect(isDisabled(testButton())).toBe(false);
    expect(h.count('GET', '/model/settings')).toBeGreaterThan(before);
    expect(h.count('POST', '/model/test')).toBe(0);
    expect(h.restricted).toEqual([]);
  });

  it('does not strand the account after a focus check finds a healthy service', async () => {
    let ready = false;
    const h = openGuide({ diag: (_index, next) => ready ? next() : unavailable(), models: (_index, next) => ready ? next() : unavailable() });
    await openChat();
    const before = h.count('GET', '/model/settings');
    ready = true;
    await act(async () => focus());
    await advance(0);
    expect(lamp()).toBe(ok);
    expect(isDisabled(testButton())).toBe(false);
    expect(h.count('GET', '/model/settings')).toBeGreaterThan(before);
  });

  it('preserves usable account settings when diagnostics responds with HTTP 500', async () => {
    const h = openGuide({ diag: () => Promise.resolve(failure(500, 'diagnostics_failed')) });
    await openChat();
    expect(h.count('GET', '/diag/state')).toBeGreaterThan(0);
    expect(lamp()).not.toBe(offline);
    expect(isDisabled(testButton())).toBe(false);
    expect(h.restricted).toEqual([]);
  });

  it('keeps unauthorized account settings read-only and avoids automatic retries for a refusal', async () => {
    const denied = () => Promise.resolve(failure(401, 'unauthorized'));
    const h = openGuide({ diag: denied, models: denied });
    await openChat();
    const before = h.count('GET', '/diag/state');
    await advance(2300);
    expect(lamp()).not.toBe(offline);
    expect(noTest()).toBe(true);
    expect(h.count('GET', '/diag/state')).toBe(before);
    expect(h.restricted).toEqual([]);
  });

  it('ignores an older failure after a newer check succeeds', async () => {
    const earlier = deferred<Reply>();
    const h = openGuide({ diag: (index, next) => index === 1 ? earlier.promise : next() });
    await guide();
    await act(async () => focus());
    await advance(0);
    expect(h.count('GET', '/diag/state')).toBe(2);
    expect(lamp()).toBe(ok);
    await act(async () => earlier.resolve(failure(0, 'offline')));
    expect(lamp()).toBe(ok);
  });

  it('ignores an older success after a newer transport failure', async () => {
    const earlier = deferred<Reply>();
    let healthy: Reply | undefined;
    const h = openGuide({ diag: async (index, next) => {
      if (index !== 1) return unavailable();
      healthy = await next();
      return earlier.promise;
    } });
    await guide();
    expect(healthy?.status).toBe(200);
    await act(async () => focus());
    await advance(0);
    expect(h.count('GET', '/diag/state')).toBe(2);
    expect(lamp()).not.toBe(ok);
    await act(async () => earlier.resolve(healthy!));
    expect(lamp()).not.toBe(ok);
  });

  it('stops automatic recovery and account rereads when the guide closes', async () => {
    const earlier = deferred<Reply>();
    const h = openGuide({ diag: (index) => index === 1 ? earlier.promise : unavailable() });
    await guide();
    expect(h.count('GET', '/diag/state')).toBe(1);
    const before = h.count('GET', '/model/settings');
    h.unmount();
    await act(async () => earlier.resolve(failure(0, 'offline')));
    await advance(2300);
    expect(h.count('GET', '/diag/state')).toBe(1);
    expect(h.count('GET', '/model/settings')).toBe(before);
  });

  it('stops automatic checks after the offline deadline and keeps manual recovery available', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let ready = false;
    const h = openGuide({ diag: (_index, next) => ready ? next() : unavailable() });
    await openChat();
    expect(lamp()).toBe(offline);
    now += 11_000;
    await advance(1000);
    expect(h.count('GET', '/diag/state')).toBe(2);
    ready = true;
    await advance(1200);
    expect(h.count('GET', '/diag/state')).toBe(2);
    expect(lamp()).toBe(offline);
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await advance(0);
    expect(lamp()).toBe(ok);
    expect(isDisabled(testButton())).toBe(false);
  });

  it('waits for the new backend generation and ignores the old in-flight check after restarting', async () => {
    const earlier = deferred<Reply>();
    let postRestart = false;
    const h = openGuide({ restart: true, diag: async (index, next) => {
      if (index === 2) return earlier.promise;
      const reply = await next();
      if (!postRestart) return reply;
      const payload = reply.body as { connections: { agentd: Record<string, unknown> } };
      return { ...reply, body: { ...payload, connections: { ...payload.connections, agentd: { ...payload.connections.agentd, started_at: '2026-12-01T18:00:00Z' } } } };
    } });
    await openChat();
    expect(lamp()).toBe(ok);
    await act(async () => focus());
    await advance(0);
    expect(h.count('GET', '/diag/state')).toBe(2);
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await advance(0);
    expect(lamp()).toBe(restarting);
    await advance(1000);
    expect(h.count('GET', '/diag/state')).toBe(3);
    expect(lamp()).toBe(restarting);
    postRestart = true;
    await advance(1000);
    expect(lamp()).toBe(ok);
    await act(async () => earlier.resolve(failure(0, 'offline')));
    expect(lamp()).toBe(ok);
  });

  it('keeps an unfinished restart visible and resumes checking when the user retries', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let newGeneration = false;
    openGuide({ restart: true, diag: async (_index, next) => {
      const reply = await next();
      if (!newGeneration) return reply;
      const body = reply.body as { connections: { agentd: Record<string, unknown> } };
      return { ...reply, body: { ...body, connections: { ...body.connections, agentd: { ...body.connections.agentd, started_at: '2026-12-01T18:00:00Z' } } } };
    } });
    await openChat();
    expect(lamp()).toBe(ok);
    fireEvent.click(screen.getByRole('switch', { name: 'AI 对话' }));
    await advance(0);
    expect(lamp()).toBe(restarting);
    now += 61_000;
    await advance(1000);
    expect(lamp()).toBe('后台服务尚未完成重启');
    newGeneration = true;
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await advance(0);
    expect(lamp()).toBe(restarting);
    await advance(1000);
    expect(lamp()).toBe(ok);
  });
});
