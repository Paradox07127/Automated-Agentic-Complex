// 角色页 and MMD: the rail's MMD item opens the MMD page; the 动作库 leaves its dances out, imported ones too.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AvatarAction, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;

const MMD_ACTION: AvatarAction = { id: 'mmd_a', label: '舞蹈甲', enabled: true, section: 'idle', durationS: 12, playable: true };

function install() {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
}

async function mount(search = '') {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '角色分区' });
  return router;
}

beforeEach(install);
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  window.location.hash = '';
});

describe('motion tabs without MMD dances', () => {
  it('the 动作 table and its tab leave out mmd_ rows and the 演出列表', async () => {
    const real = bridge.avatar.actions.bind(bridge.avatar);
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [...(await real()), { ...MMD_ACTION }]);
    await mount('&pane=motion');
    await screen.findAllByText('点头附和');
    expect(document.querySelector('[data-motion="nod"]')).not.toBeNull();
    expect(document.querySelector('[data-motion="mmd_a"]')).toBeNull();
    expect(screen.queryByRole('region', { name: '演出列表' })).toBeNull();
  });

  it('the 动作库 tags imported motions but lists no VMD dance', async () => {
    const real = bridge.avatar.actions.bind(bridge.avatar);
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [
      ...(await real()),
      { id: 'mmd_old', label: '旧舞蹈', enabled: true, section: 'idle', durationS: 8, playable: true },
      { id: 'bvh_walk', label: 'walk', enabled: true, section: 'idle', durationS: 3, playable: true },
    ]);
    vi.spyOn(bridge.character, 'listImportedMotions').mockResolvedValue({
      ok: true,
      motions: [
        { id: 'mmd_old', clip: 'imported_mmd_old', title: '旧舞蹈', format: 'vmd', durationS: 8, hasBgm: true, createdAt: null, warnings: [] },
        { id: 'bvh_walk', clip: 'imported_bvh_walk', title: 'walk', format: 'bvh', durationS: 3, hasBgm: false, createdAt: null, warnings: [] },
      ],
    });
    await mount('&pane=motion');
    await screen.findByRole('radio', { name: '导入' });
    expect(Array.from(document.querySelectorAll('[data-source="imported"]')).map((e) => e.getAttribute('data-motion'))).toEqual(['bvh_walk']);
    expect(document.querySelector('[data-motion="mmd_old"]')).toBeNull();
  });
});
