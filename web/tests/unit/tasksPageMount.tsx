// The whole tasks page over the fake bridge, for tests that act on it as the user does.
import { vi } from 'vitest';
import type { AgentdResponse, StreamEvent } from '../../src/bridge/protocol';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { TasksPage } from '../../src/pages/tasks/Page';
import { mountPage } from './mountPage';

type Call = { method: string; path: string; body: unknown; headers: Record<string, string> | undefined };
type Answer = AgentdResponse<unknown> | Promise<AgentdResponse<unknown> | null> | null;

/** Fake bridge with the normal mock and a quiet feed that `emit` speaks on and `lose` drops; `override` may answer a request instead. */
export function installBridge(override: (method: string, path: string, body: unknown) => Answer = () => null) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const real = bridge.agentd.request.bind(bridge.agentd);
  const calls: Call[] = [];
  const heard = new Map<(e: StreamEvent) => void, () => void>();
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    calls.push({ method, path, body, headers: headers as Call['headers'] });
    return ((await override(method, path, body)) ?? (await real(method, path, body))) as never;
  });
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on, lost) => (heard.set(on, lost), () => void heard.delete(on)));
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  window.agenticComplex = bridge;
  return {
    bridge,
    calls,
    writes: () => calls.filter((c) => c.method !== 'GET').map(({ method, path, body }) => ({ method, path, body })),
    emit: (event: string, data: unknown = {}) => heard.forEach((_, on) => on({ event, id: null, data: JSON.stringify(data) })),
    lose: () => heard.forEach((lost) => lost()),
  };
}

/** The page at `/tasks?still=1<search>`; its foot bar renders in place. */
export function mountTasksPage(search = '') {
  const client = createQueryClient();
  const { router } = mountPage(TasksPage, `/tasks?still=1${search}`, { client, toasts: true });
  return { router, client };
}

export const row = (id: string) => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
