import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { ImportPane } from '../../src/pages/character/ImportPane';
import { CharacterPage } from '../../src/pages/character/Page';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { setNavRouter } from '../../src/shell/nav';
import { isDisabled } from './dom';
import type { ImportState } from '../../../protocol/ui-bridge/motion.mts';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;
const IDLE: ImportState = { running: false, kind: null, title: null, stage: null, fraction: 0 };

async function mount(search: string) {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '角色分区' });
}

const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };

async function mountMmd() {
  const root = createRootRoute({ component: () => <MmdPage shell={SHELL} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: '舞蹈库' });
}

/** Captures every `character.onImport` callback; `push` reaches them all. */
function pushes() {
  const cbs = new Set<(s: ImportState) => void>();
  vi.spyOn(bridge.character, 'onImport').mockImplementation((cb) => {
    cbs.add(cb);
    return () => cbs.delete(cb);
  });
  return { push: (s: ImportState) => cbs.forEach((cb) => cb(s)) };
}

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('导入 pane', () => {
  it('shows a character package import above 角色管理 on 总览 with its stage and percent, and holds the heads', async () => {
    const sink = pushes();
    await mount('');
    await screen.findByRole('button', { name: '全部角色' });
    const other = (await bridge.character.list()).find((c) => !c.active)!;
    const head = () => within(screen.getByRole('group', { name: '角色头像' })).getByRole('button', { name: other.name }) as HTMLButtonElement;
    await act(async () => sink.push({ running: true, kind: 'package', title: 'jsspsi', stage: 'write', fraction: 0.35 }));
    const run = screen.getByRole('status', { name: '导入进度' });
    expect(run.textContent).toContain('jsspsi');
    expect(run.textContent).toContain('导入角色 │ 写入角色包');
    expect(run.textContent).toContain('35%');
    expect(isDisabled(head())).toBe(true);
    await act(async () => sink.push(IDLE));
    expect(screen.queryByRole('status', { name: '导入进度' })).toBeNull();
    expect(isDisabled(head())).toBe(false);
  });

  it('ends 导入动作… in the go arrow, not the confirm check: it opens a file picker', () => {
    render(<ImportPane motionImport={{ running: false, note: null, run: vi.fn() }} importing={IDLE} />);
    expect(screen.getByRole('button', { name: '导入动作…' }).getAttribute('data-tail')).toBe('chev');
  });
});

describe('MMD page', () => {
  it('shows any running import on the library strip and disables 导入 MMD', async () => {
    const sink = pushes();
    await mountMmd();
    const btn = await screen.findByRole('button', { name: '导入 MMD…' });
    await act(async () => sink.push({ running: true, kind: 'outfit', title: 'SummerMod', stage: 'publish', fraction: 0.9 }));
    const strip = screen.getByRole('status', { name: 'MMD 导入' });
    expect(within(strip).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('90');
    expect(strip.textContent).toContain('正在导入「SummerMod」发布');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    await act(async () => sink.push(IDLE));
    expect(screen.queryByRole('status', { name: 'MMD 导入' })).toBeNull();
  });
});
