// The first-run surface must recover over its allowed diagnostics read.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, AgenticComplexBridge } from '../../src/bridge/protocol';
import { OnboardingPage } from '../../src/pages/onboarding/Page';

type Reply = AgentdResponse<unknown>;
type Reads = (index: number, next: () => Promise<Reply>) => Promise<Reply>;

const ok = '后台服务';
const offline = '后台服务未运行';
const restarting = '正在重启后台服务';
const lamp = () => document.querySelector('[title="后台服务"]')?.textContent?.trim();
const failure = (status: number, code: string): Reply => ({ status, body: null, error: { code, detail: code } });
const unavailable = () => Promise.resolve(failure(0, 'offline'));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    app: { ...fake.app, onRuntime: () => { denied('app.onRuntime'); return () => {}; } },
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

const guide = () => screen.findByRole('group', { name: '首次设置操作' });
const testButton = () => screen.getByRole<HTMLButtonElement>('button', { name: '测试' });
const blocked = (button: HTMLButtonElement) => button.disabled || button.getAttribute('aria-disabled') === 'true';

async function openChat() {
  fireEvent.click(await screen.findByRole('tab', { name: '02 对话' }));
  return await screen.findByRole<HTMLButtonElement>('button', { name: '测试' });
}

const focus = () => { window.dispatchEvent(new FocusEvent('focus')); };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('onboarding recovery contract', () => {
  it('keeps ordinary onboarding usable without changing bridge permissions or probing a model', async () => {
    const h = openGuide();
    const test = await openChat();
    expect(lamp()).toBe(ok);
    expect(blocked(test)).toBe(false);
    expect(h.restricted).toEqual([]);
    expect(h.count('POST', '/model/test')).toBe(0);
  });

  it('recovers in the same window and rereads account settings without a click', async () => {
    let ready = false;
    const h = openGuide({ diag: (_index, next) => ready ? next() : unavailable(), models: (_index, next) => ready ? next() : unavailable() });
    const test = await openChat();
    expect(blocked(test)).toBe(true);
    const before = h.count('GET', '/model/settings');
    ready = true;
    await waitFor(() => expect(lamp()).toBe(ok), { timeout: 4000 });
    await waitFor(() => expect(blocked(testButton())).toBe(false));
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
    await waitFor(() => expect(lamp()).toBe(ok));
    await waitFor(() => expect(blocked(testButton())).toBe(false));
    expect(h.count('GET', '/model/settings')).toBeGreaterThan(before);
  });

  it('preserves usable account settings when diagnostics responds with HTTP 500', async () => {
    const h = openGuide({ diag: () => Promise.resolve(failure(500, 'diagnostics_failed')) });
    const test = await openChat();
    expect(h.count('GET', '/diag/state')).toBeGreaterThan(0);
    expect(lamp()).not.toBe(offline);
    expect(blocked(test)).toBe(false);
    expect(h.restricted).toEqual([]);
  });

  it('keeps unauthorized account settings read-only and avoids automatic retries for a refusal', async () => {
    const denied = () => Promise.resolve(failure(401, 'unauthorized'));
    const h = openGuide({ diag: denied, models: denied });
    const test = await openChat();
    const before = h.count('GET', '/diag/state');
    await act(async () => pause(2300));
    expect(lamp()).not.toBe(offline);
    expect(blocked(test)).toBe(true);
    expect(h.count('GET', '/diag/state')).toBe(before);
    expect(h.restricted).toEqual([]);
  });

  it('ignores an older failure after a newer check succeeds', async () => {
    const earlier = deferred<Reply>();
    const h = openGuide({ diag: (index, next) => index === 1 ? earlier.promise : next() });
    await guide();
    await act(async () => focus());
    await waitFor(() => expect(h.count('GET', '/diag/state')).toBe(2));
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
    await waitFor(() => expect(healthy?.status).toBe(200));
    await act(async () => focus());
    await waitFor(() => expect(h.count('GET', '/diag/state')).toBe(2));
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
    await act(async () => {
      earlier.resolve(failure(0, 'offline'));
      await pause(2300);
    });
    expect(h.count('GET', '/diag/state')).toBe(1);
    expect(h.count('GET', '/model/settings')).toBe(before);
  });

  it('stops automatic checks after the offline deadline and keeps manual recovery available', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let ready = false;
    const h = openGuide({ diag: (_index, next) => ready ? next() : unavailable() });
    await openChat();
    await waitFor(() => expect(lamp()).toBe(offline));
    now += 11_000;
    await waitFor(() => expect(h.count('GET', '/diag/state')).toBe(2), { timeout: 2400 });
    ready = true;
    await act(async () => pause(1200));
    expect(h.count('GET', '/diag/state')).toBe(2);
    expect(lamp()).toBe(offline);
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(lamp()).toBe(ok));
    await waitFor(() => expect(blocked(testButton())).toBe(false));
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
    await waitFor(() => expect(lamp()).toBe(ok));
    await act(async () => focus());
    await waitFor(() => expect(h.count('GET', '/diag/state')).toBe(2));
    fireEvent.click(screen.getByRole('switch', { name: '轻量 AI（对话、语音、记忆）' }));
    await waitFor(() => expect(lamp()).toBe(restarting));
    await waitFor(() => expect(h.count('GET', '/diag/state')).toBe(3), { timeout: 1700 });
    expect(lamp()).toBe(restarting);
    postRestart = true;
    await waitFor(() => expect(lamp()).toBe(ok), { timeout: 1700 });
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
    await waitFor(() => expect(lamp()).toBe(ok));
    fireEvent.click(screen.getByRole('switch', { name: '轻量 AI（对话、语音、记忆）' }));
    await waitFor(() => expect(lamp()).toBe(restarting));
    now += 61_000;
    await waitFor(() => expect(lamp()).toBe('后台服务尚未完成重启'), { timeout: 2400 });
    newGeneration = true;
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => expect(lamp()).toBe(restarting));
    await waitFor(() => expect(lamp()).toBe(ok), { timeout: 2400 });
  });
});
