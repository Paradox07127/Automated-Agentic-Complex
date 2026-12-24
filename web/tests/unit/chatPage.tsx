import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { dropDraft } from '../../src/pages/chat/Composer';
import { PageReads } from '../../src/features/fix';
import { ChatPage } from '../../src/pages/chat/Page';
import { forgetFailures } from '../../src/pages/chat/useSendState';
import { ToastHost } from '../../src/shell/toast';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

/** Importing this file sets up and cleans up the chat page around each test. */
beforeEach(() => {
  pluginsOn();
  // Publish the mock reads without waiting for three timer ticks.
  notifyManager.setScheduler(queueMicrotask);
});
afterEach(() => {
  notifyManager.setScheduler(defaultScheduler);
  pluginsReset();
  cleanup();
  vi.useRealTimers();
  // The page keeps drafts and failed lines for its life.
  dropDraft(C1);
  forgetFailures(C1);
  delete window.agenticComplex;
  window.location.hash = '';
  setDevMode(true);
});

/** The fake bridge over `routes` at the fixtures' time; `of` gives the bodies sent to a path, `emit` plays a feed event. */
export function chatBridge(routes: MockRoute[] = [], over: (base: AgenticComplexBridge) => Partial<AgenticComplexBridge> = () => ({})) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({ surface: 'main', still: true, routes });
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const subs: Array<(e: StreamEvent) => void> = [];
  window.agenticComplex = {
    ...base,
    agentd: { ...base.agentd, request: (method, path, body, headers) => (calls.push({ method, path, body }), base.agentd.request(method, path, body, headers)) },
    feed: { subscribe: (e) => (subs.push(e), () => {}) },
    ...over(base),
  };
  return {
    calls,
    of: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path).map((c) => c.body),
    emit: (event: string, data: unknown) => act(() => subs.forEach((s) => s({ event, id: null, data: JSON.stringify(data) }))),
  };
}

export async function mountChat(search = '', ready: string | RegExp = '按项目分组，不要按日期。') {
  const router = createRouter({ routeTree: createRootRoute({ component: () => <PageReads><ChatPage /></PageReads> }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await screen.findAllByText(ready);
  return thread;
}

export const box = (thread: HTMLElement) => within(thread).getByRole<HTMLTextAreaElement>('textbox', { name: '消息' });
export const type = (thread: HTMLElement, text: string) => fireEvent.change(box(thread), { target: { value: text } });
export const press = (thread: HTMLElement) => fireEvent.keyDown(box(thread), { key: 'Enter' });
export const topics = () => screen.getByRole('navigation', { name: '话题' });
export const tab = (name: string) => within(screen.getByRole('tablist', { name: '角色' })).getByRole('tab', { name: new RegExp(`^${name}`) });
export const live = (thread: HTMLElement) => [...thread.querySelectorAll<HTMLElement>('[data-live]')];

/** Sends `text`, which agentd takes as `line`; gives its live row. */
export async function sendLive(thread: HTMLElement, text: string, line: string) {
  type(thread, text);
  press(thread);
  return waitFor(() => {
    const row = thread.querySelector<HTMLElement>(`[data-live="${line}"]`);
    expect(row).toBeTruthy();
    return row!;
  });
}

/** Sends are taken as `line-1` / `run-1`, `line-2` / `run-2`, … */
export function takesLines(side = false): MockRoute {
  let n = 0;
  return { method: 'POST', path: '/conversations/:id/messages', handler: () => (++n, { status: 202, body: { line_id: `line-${n}`, generation: 1, run_id: `run-${n}`, side } }) };
}
