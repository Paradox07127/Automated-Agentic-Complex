// 动作库: an imported row's format tag, the 导入 filter, and its 改名 and 删除 through Dialog on the row (VMD dances are on the MMD view).
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ImportedMotionEntry } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { ImportPane } from '../../src/pages/character/ImportPane';
import { MotionTable, type MotionGroup } from '../../src/pages/character/MotionTable';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast } from '../../src/shell/toast';
import { isDisabled } from './dom';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;

function install() {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
}

async function mount(search = '', component: RouteComponent = CharacterPage) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('[data-page]')).not.toBeNull());
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
// A BVH import: the fake's own VMD import is an MMD dance, which the 动作 table and the 导入 pane leave out.
const ID = 'bvh_walk';
const BVH: ImportedMotionEntry = { id: ID, clip: `imported_${ID}`, title: '示例舞蹈', format: 'bvh', durationS: 3, hasBgm: false, createdAt: null, warnings: [] };
const rowOf = () => document.querySelector<HTMLElement>(`[data-motion="${ID}"]`);
const GROUPS: MotionGroup[] = [{ key: 'idle', name: '待机', rows: [{ a: { id: ID, label: BVH.title, enabled: true, section: 'idle', durationS: 3 }, no: '01' }] }];

/** The character's imported motions as the native library keeps them. */
function bvhLibrary() {
  let lib: ImportedMotionEntry[] = [];
  const real = bridge.avatar.actions.bind(bridge.avatar);
  vi.spyOn(bridge.character, 'importMotion').mockImplementation(async () => {
    lib = [{ ...BVH }];
    return { ok: true, action: { id: ID, title: BVH.title, durationS: BVH.durationS, hasBgm: false, format: 'bvh', warnings: [] } };
  });
  vi.spyOn(bridge.character, 'listImportedMotions').mockImplementation(async () => ({ ok: true, motions: lib.map((m) => ({ ...m })) }));
  vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [
    ...(await real()),
    ...lib.map((m) => ({ id: m.id, label: m.title, enabled: true, section: 'idle', durationS: m.durationS, playable: true })),
  ]);
  vi.spyOn(bridge.character, 'removeMotion').mockImplementation(async (_c, id) => {
    lib = [];
    return { ok: true, id };
  });
  return vi.spyOn(bridge.character, 'renameMotion').mockImplementation(async (_c, id, title) => {
    lib = lib.map((m) => ({ ...m, title }));
    return { ok: true, id, title };
  });
}

beforeEach(() => {
  vi.mocked(pushToast).mockClear();
  install();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('motion library', () => {
  it('tags an imported row and filters to it; renames and removes it on its row', async () => {
    const rename = bvhLibrary();
    await mount('&pane=motion');
    await click(await screen.findByRole('button', { name: '导入动作…' }));
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    await click(screen.getByRole('tab', { name: '动作库' }));
    await waitFor(() => expect(rowOf()).not.toBeNull());
    expect(within(rowOf()!).getByText('BVH')).toBeTruthy();
    const imported = screen.getByRole('radio', { name: '导入' });
    expect(imported.getAttribute('aria-checked')).toBe('false');
    await click(imported);
    expect(imported.getAttribute('aria-checked')).toBe('true');
    expect(Array.from(document.querySelectorAll('[data-motion]')).map((r) => r.getAttribute('data-motion'))).toEqual([ID]);
    // Her own rows have no 改名.
    await click(screen.getByRole('radio', { name: '自带' }));
    expect(within(screen.getByRole('grid', { name: '全部动作' })).queryByRole('button', { name: '重命名' })).toBeNull();
    await click(screen.getByRole('radio', { name: '全部' }));

    await click(within(rowOf()!).getByRole('button', { name: '重命名' }));
    let dialog = screen.getByRole('dialog', { name: '重命名' });
    let input = within(dialog).getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('示例舞蹈');
    fireEvent.change(input, { target: { value: '慢舞' } });
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }));
    expect(rename).toHaveBeenCalledWith('si', ID, '慢舞');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(rowOf()?.textContent).toContain('慢舞'));

    await click(within(rowOf()!).getByRole('button', { name: '重命名' }));
    dialog = screen.getByRole('dialog', { name: '重命名' });
    input = within(dialog).getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '不要' } });
    await act(async () => void fireEvent.keyDown(input, { key: 'Escape' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rowOf()?.textContent).toContain('慢舞');

    await click(within(rowOf()!).getByRole('button', { name: '删除' }));
    dialog = screen.getByRole('dialog', { name: '删除动作' });
    expect(dialog.textContent).toContain('删除后将无法恢复，角色会自动重新加载');
    await click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(rowOf()).toBeNull());
    expect(bridge.character.removeMotion).toHaveBeenCalledWith('si', ID);
    expect(bridge.character.listImportedMotions).toHaveBeenCalledWith('si');
  });

  it('shows no source filter and no 改名 without an imported motion, and the import flow lists nothing', async () => {
    const list = vi.spyOn(bridge.character, 'listImportedMotions');
    await mount('&pane=motion');
    await screen.findAllByText('点头附和');
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByRole('radiogroup', { name: '筛选动作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重命名' })).toBeNull();
    await click(screen.getByRole('button', { name: '导入动作…' }));
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button', { name: '重命名' })).toBeNull();
  });

  it('greys out 改名 and 删除 while the avatar is not running', () => {
    render(
      <MotionTable
        groups={GROUPS}
        sel=""
        onSel={() => {}}
        library={{ character: 'si', byId: { [ID]: BVH }, rename: () => {}, remove: () => {}, busy: false, error: null, refetch: () => {} }}
        offline
        lock={false}
      />,
    );
    expect(isDisabled(screen.getByRole('button', { name: '重命名' }))).toBe(true);
    const why = screen.getByRole('button', { name: '重命名' }).getAttribute('aria-describedby')!;
    expect(document.getElementById(why)?.textContent).toBe('角色未运行');
    expect(isDisabled(screen.getByRole('button', { name: '删除' }))).toBe(true);
  });

  it('says why 导入动作… is off while an import runs', () => {
    render(<ImportPane motionImport={{ running: false, note: null, run: () => {} }} importing={{ running: true, kind: 'outfit', title: null, stage: null, fraction: 0 }} />);
    expect(screen.getByRole('button', { name: /导入动作/ }).title).toBe('导入中');
  });

  it('closes an open delete dialog when the character changes, so it cannot delete on the new one', async () => {
    const remove = vi.fn();
    const table = (character: string) => (
      <MotionTable groups={GROUPS} sel="" onSel={() => {}} library={{ character, byId: { [ID]: BVH }, rename: () => {}, remove, busy: false, error: null, refetch: () => {} }} offline={false} lock={false} />
    );
    const { rerender } = render(table('si'));
    await click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByRole('dialog', { name: '删除动作' })).toBeTruthy();
    rerender(table('cedar'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the listed motions and offers a retry when a later list read answers busy', async () => {
    bvhLibrary();
    await mount('&pane=motion');
    await click(await screen.findByRole('button', { name: '导入动作…' }));
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    await click(screen.getByRole('tab', { name: '动作库' }));
    await waitFor(() => expect(rowOf()).not.toBeNull());
    vi.mocked(bridge.character.listImportedMotions).mockResolvedValue({ ok: false, reason: 'busy', detail: '角色正在切换，或另一个导入还没完成' });
    await click(screen.getByRole('button', { name: '导入动作…' }));
    await click(screen.getByRole('button', { name: /^导入动作…/ }));
    await click(screen.getByRole('tab', { name: '动作库' }));
    await waitFor(() => expect(screen.getByText(/读取导入的动作失败/)).toBeTruthy());
    expect(rowOf()).not.toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });
});
