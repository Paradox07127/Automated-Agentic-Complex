// 「让角色看看」: what leaves the machine is what the user ticked, and her fixes run only on a click.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { LookPanel } from '../../src/features/fix/LookPanel';
import { setPlugins } from '../../src/shell/plugins';

const show = () =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <LookPanel code="speech_failed" actions={null} />
    </QueryClientProvider>,
  );
/** 让角色看看, once it can be pressed. */
async function ask() {
  const key = await screen.findByRole('button', { name: '让角色看看' });
  await waitFor(() => expect(key.getAttribute('aria-disabled')).toBeNull());
  return key;
}

let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  bridge = window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  setPlugins({});
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('sends only the ticked items, and runs a fix she picked only on a click', async () => {
  const real = bridge.agentd.request.bind(bridge.agentd);
  const sent: Array<{ items: Array<{ id: string }> }> = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'POST', path: string, body?: unknown) => {
    if (path !== '/say/look') return real(method, path, body);
    sent.push(body as (typeof sent)[number]);
    return Promise.resolve({ status: 200, body: { text: '重启一下就好。', actions: ['restart_backend'] } });
  }) as typeof bridge.agentd.request);
  const restart = vi.spyOn(bridge.supervisor, 'restart');
  show();
  fireEvent.click(await ask());
  fireEvent.click(await screen.findByRole('checkbox', { name: '最近记录' }));
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const answer = (await screen.findByText('重启一下就好。')).closest('[data-look]') as HTMLElement;
  expect(sent.map((b) => b.items.map((i) => i.id))).toEqual([['error', 'app', 'status', 'manual']]);
  expect(restart).not.toHaveBeenCalled();
  fireEvent.click(within(answer).getByRole('button', { name: '重启后台服务' }));
  expect(restart).toHaveBeenCalledWith('agentd');
});

it('prepares only the error’s own records of the last hour, at most 20, and only the state of each process', async () => {
  const now = Date.now();
  const row = (code: string, component: string, ago: number) => ({ source: 'agentd' as const, at: now - ago, component, code, message: `${component} ${code}`, detail: null, turn_id: null, trace_id: null, req: null, count: 1 });
  const errors = vi.spyOn(bridge.logs, 'errors').mockResolvedValue({ records: [row('speech_failed', 'voice', 1000), row('timeout', 'voice', 2000), row('auth_expired', 'agentd', 3000), row('speech_failed', 'voice', 2 * 3_600_000)] });
  const request = vi.spyOn(bridge.agentd, 'request');
  const prepared = async () => {
    show();
    fireEvent.click(await ask());
    await screen.findByRole('checkbox', { name: '最近记录' });
    return request.mock.calls.findLast(([, path]) => path === '/say/look/preview')![2] as { records: Array<{ message: string }>; app: { processes: unknown } };
  };
  const body = await prepared();
  expect(body.records.map((r) => r.message)).toEqual(['voice speech_failed', 'voice timeout']);
  expect(body.app.processes).toEqual({ agentd: 'running', avatar: 'running' });
  cleanup();
  errors.mockResolvedValue({ records: Array.from({ length: 30 }, (_, i) => row('speech_failed', 'voice', i)) });
  expect((await prepared()).records).toHaveLength(20);
});

it('cannot be asked with AI 对话 off', async () => {
  setPlugins({ 'plugins.light_ai': false });
  const request = vi.spyOn(bridge.agentd, 'request');
  show();
  await screen.findByText('「AI 对话」已关闭');
  fireEvent.click(screen.getByRole('button', { name: '让角色看看' }));
  await new Promise((r) => setTimeout(r, 20));
  expect(request).not.toHaveBeenCalled();
});
