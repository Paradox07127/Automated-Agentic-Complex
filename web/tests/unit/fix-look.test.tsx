// 「让角色看看」: what leaves the machine is what the user ticked, and her fixes run only on a click.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { LookPanel } from '../../src/features/fix/LookPanel';

let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  bridge = window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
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
  render(
    <QueryClientProvider client={createQueryClient()}>
      <LookPanel code="speech_failed" actions={null} />
    </QueryClientProvider>,
  );
  const ask = await screen.findByRole('button', { name: '让角色看看' });
  await waitFor(() => expect(ask.getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(ask);
  fireEvent.click(await screen.findByRole('checkbox', { name: '最近记录' }));
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const answer = (await screen.findByText('重启一下就好。')).closest('[data-look]') as HTMLElement;
  expect(sent.map((b) => b.items.map((i) => i.id))).toEqual([['error', 'app', 'status', 'manual']]);
  expect(restart).not.toHaveBeenCalled();
  fireEvent.click(within(answer).getByRole('button', { name: '重启后台服务' }));
  expect(restart).toHaveBeenCalledWith('agentd');
});
