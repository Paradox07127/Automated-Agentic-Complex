// 功能's cards and details say who pays for a model-billed plug-in: the user's own account and quota on an existing sign-in, usage under an API key.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

async function mount(search: string) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const card = (id: string) => document.querySelector(`[data-row="plugins.${id}"]`)?.textContent;

it.each([['native', '用你自己的账号和额度', '按模型用量计费'], ['api_key', '按模型用量计费', '用你自己的账号和额度']])('signed in with %s it says %s', async (auth, says, not) => {
  pluginsOn();
  const fake = createFakeBridge({ surface: 'main', still: true });
  const request = (async (method, path, body) => {
    const r = await fake.agentd.request(method, path, body);
    return auth === 'api_key' && path.startsWith('/character/runtime') ? { ...r, body: { ...(r.body as object), auth_source: auth } } : r;
  }) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request } };
  await mount('');
  await waitFor(() => expect(card('screen_reading')).toContain(says));
  expect(card('light_ai')).toContain(says);
  expect(card('screen_reading')).not.toContain(not);
  expect(card('computer_use')).not.toContain(says);
  cleanup();
  await mount('&item=plugins.screen_reading');
  await waitFor(() => expect(screen.getByRole('complementary').textContent).toContain(says));
});
