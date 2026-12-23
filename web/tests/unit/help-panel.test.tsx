import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { HelpPanel } from '../../src/features/help/HelpPanel';
import { recentErrors } from '../../src/features/help/TroubleTab';
import { useChatInput } from '../../src/shell/chatInput';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from './plugins';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  setPlugins({});
  useChatInput.setState({ words: null });
});

it('opens on the article asked for; an app: link in it closes the window and goes there', () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page="chat" initialDetail={{ entryId: 'voice' }} />
    </QueryClientProvider>,
  );
  fireEvent.click(within(screen.getByRole('dialog', { name: '公告' })).getByRole('button', { name: '语音音量' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: 'voice_volume' })}`);
});

it('问角色 on an error opens 对话 with it written in the input, unsent; not there while no chat engine is on', async () => {
  const bridge = (window.agenticComplex = createFakeBridge({ surface: 'main', still: true }));
  bridge.logs.errors = async () => ({ records: [{ source: 'agentd', at: Date.now(), component: 'provider', code: 'timeout', message: '', detail: null, turn_id: null, trace_id: null, req: null, count: 1 }] });
  const request = vi.spyOn(bridge.agentd, 'request');
  const open = () => render(
    <QueryClientProvider client={createQueryClient()}>
      <HelpPanel page="chat" initialDetail={{ tab: 'trouble' }} />
    </QueryClientProvider>,
  );
  setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  open();
  await screen.findByRole('heading', { name: /已经超时/ });
  expect(screen.queryByRole('button', { name: '问角色' })).toBeNull();
  cleanup();
  setPlugins({ 'plugins.light_ai': true });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '问角色' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(window.location.hash).toBe(`#${navRoute({ page: 'chat' })}`);
  expect(useChatInput.getState().words).toMatch(/已经超时（timeout）/);
  expect(request.mock.calls.filter(([method]) => method === 'POST' ).map(([, path]) => path)).not.toContain('/say');
});

it('an agentd request refused for a reason the table has no words for is no entry; one that broke is', () => {
  const row = (code: string, message: string) =>
    ({ source: 'agentd' as const, at: Date.now(), component: 'agentd', code, message, detail: null, turn_id: null, trace_id: null, req: null, count: 1 });
  const listed = recentErrors([row('busy', 'POST /interaction/tap 409'), row('no_memory', 'GET /memory/facts 503'), row('output_truncated', 'text turn failed: x')]);
  expect(listed.map((r) => r.code).sort()).toEqual(['no_memory', 'output_truncated']);
});
