// Chat: with 语音 on and no voice model installed, her latest reply says it came as text only and leads to 功能 › 语音.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { ChatPage } from '../../src/pages/chat/Page';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

const LINE = /只有文字：还没有语音模型/;

async function mount(tts: Partial<RuntimeSnapshot['tts']>) {
  const base = createFakeBridge({ surface: 'main', still: true });
  const snap = await base.app.runtime();
  const now = { ...snap, tts: { ...snap.tts, ...tts } };
  window.agenticComplex = { ...base, app: { ...base.app, runtime: async () => now, onRuntime: (cb) => (cb(now), () => {}) }, feed: { subscribe: () => () => {} } };
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(thread).findByText('按项目分组，不要按日期。');
  return thread;
}

it('says under her latest reply only that it came as text, and a click opens 功能 › 语音', async () => {
  const thread = await mount({ state: 'off', reason: 'breeze_model_absent' });
  const line = await within(thread).findByRole('button', { name: LINE });
  expect(line.textContent).toContain('只有文字：还没有语音模型 │ 去「功能 › 语音」下载');
  expect(within(thread).getAllByRole('button', { name: LINE })).toHaveLength(1);
  expect(line.closest('[data-kind="ai"]')?.hasAttribute('data-latest')).toBe(true);
  fireEvent.click(line);
  expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: 'tts' })}`);
});

it('says nothing with a voice model or with 语音 off', async () => {
  let thread = await mount({ state: 'ready', reason: null });
  await waitFor(() => expect(thread.querySelector('[data-latest]')).toBeTruthy());
  expect(within(thread).queryByRole('button', { name: LINE })).toBeNull();
  cleanup();
  setPlugins({ 'plugins.voice': false });
  thread = await mount({ state: 'off', reason: 'breeze_model_absent' });
  await new Promise((r) => setTimeout(r, 50));
  expect(within(thread).queryByRole('button', { name: LINE })).toBeNull();
});
