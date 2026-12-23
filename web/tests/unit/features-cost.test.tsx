// 功能's details say who pays for a model-billed plug-in: the user's own account and quota on an existing sign-in, usage under an API key.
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
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it.each([['native', '用你自己的账号和额度', '按模型用量计费'], ['api_key', '按模型用量计费', '用你自己的账号和额度']])('signed in with %s it says %s', async (auth, says, not) => {
  pluginsOn();
  const fake = createFakeBridge({ surface: 'main', still: true });
  const request = (async (method, path, body) => {
    const r = await fake.agentd.request(method, path, body);
    return auth === 'api_key' && path.startsWith('/character/runtime') ? { ...r, body: { ...(r.body as object), auth_source: auth } } : r;
  }) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request } };
  for (const id of ['light_ai', 'screen_reading']) {
    await mount(`&item=plugins.${id}`);
    await waitFor(() => expect(screen.getByRole('complementary').textContent).toContain(says));
    expect(screen.getByRole('complementary').textContent).not.toContain(not);
    cleanup();
  }
  await mount('&item=plugins.computer_use');
  expect((await screen.findByRole('complementary')).textContent).not.toContain(says);
});
