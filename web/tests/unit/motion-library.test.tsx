import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ImportedMotionEntry } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MotionTable, type MotionGroup } from '../../src/pages/character/MotionTable';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast } from '../../src/shell/toast';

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
  const lib = (character: string, remove = vi.fn()) => ({ character, byId: { [ID]: BVH }, rename: () => {}, remove, busy: false, error: null, refetch: () => {} });
  const importBvh = async () => {
    await mount('&pane=motion');
    await click(await screen.findByRole('button', { name: '导入…' }));
    await click(await screen.findByRole('button', { name: /^导入动作…/ }));
    await click(screen.getByRole('tab', { name: '动作库' }));
    await waitFor(() => expect(rowOf()).not.toBeNull());
  };

  it('tags an imported row and filters to it; 多选 picks it to rename, then deletes it after the page asks', async () => {
    const rename = bvhLibrary();
    await importBvh();
    expect(within(rowOf()!).getByText('导入')).toBeTruthy();
    const imported = screen.getByRole('radio', { name: '导入' });
    expect(imported.getAttribute('aria-checked')).toBe('false');
    await click(imported);
    expect(imported.getAttribute('aria-checked')).toBe('true');
    expect(Array.from(document.querySelectorAll('[data-motion]')).map((r) => r.getAttribute('data-motion'))).toEqual([ID]);
    await click(screen.getByRole('radio', { name: '全部' }));
    // No edit keys on the rows: 多选 holds them.
    expect(within(rowOf()!).queryByRole('button', { name: '重命名' })).toBeNull();

    await click(screen.getByRole('button', { name: '多选' }));
    // Her own motions cannot be picked.
    const nod = document.querySelector<HTMLElement>('[data-motion="nod"]')!;
    expect(nod.getAttribute('aria-disabled')).toBe('true');
    expect(within(nod).queryByRole('button')).toBeNull();
    await click(within(rowOf()!).getByRole('button', { name: /示例舞蹈/ }));
    expect(screen.getByRole('toolbar', { name: '多选' }).textContent).toContain('已选1个');
    await click(screen.getByRole('button', { name: '重命名' }));
    let dialog = screen.getByRole('dialog', { name: '重命名' });
    const input = within(dialog).getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('示例舞蹈');
    fireEvent.change(input, { target: { value: '慢舞' } });
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }));
    expect(rename).toHaveBeenCalledWith('si', ID, '慢舞');
    await waitFor(() => expect(rowOf()?.textContent).toContain('慢舞'));

    await click(screen.getByRole('button', { name: '删除所选' }));
    dialog = screen.getByRole('dialog', { name: '删除 1 个动作？' });
    expect(dialog.textContent).toContain('删除后将无法恢复，角色会自动重新加载');
    expect(bridge.character.removeMotion).not.toHaveBeenCalled();
    await click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(rowOf()).toBeNull());
    expect(bridge.character.removeMotion).toHaveBeenCalledWith('si', ID);
    expect(bridge.character.listImportedMotions).toHaveBeenCalledWith('si');
    // Nothing left to pick: 多选 has gone with the bar.
    expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
    expect(screen.queryByRole('button', { name: '多选' })).toBeNull();
  });

  it('deletes the picked ones one after another and stops at the first that fails, saying which', async () => {
    const two = [{ ...BVH }, { ...BVH, id: 'bvh_run', clip: 'imported_bvh_run', title: '跑步' }];
    vi.spyOn(bridge.character, 'listImportedMotions').mockResolvedValue({ ok: true, motions: two });
    const real = bridge.avatar.actions.bind(bridge.avatar);
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [
      ...(await real()),
      ...two.map((m) => ({ id: m.id, label: m.title, enabled: true, section: 'idle', durationS: m.durationS, playable: true })),
    ]);
    const remove = vi.spyOn(bridge.character, 'removeMotion').mockResolvedValueOnce({ ok: false, reason: 'busy', detail: '另一个导入还没完成' });
    await mount('&pane=motion');
    await waitFor(() => expect(rowOf()).not.toBeNull());
    await click(screen.getByRole('button', { name: '多选' }));
    await click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByRole('toolbar', { name: '多选' }).textContent).toContain('已选2个');
    await click(screen.getByRole('button', { name: '删除所选' }));
    await click(within(screen.getByRole('dialog', { name: '删除 2 个动作？' })).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('示例舞蹈'), expect.objectContaining({ severity: 'danger' })));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('si', ID);
  });

  it('keeps 多选 and its picks when the delete confirm is cancelled', async () => {
    bvhLibrary();
    await importBvh();
    await click(screen.getByRole('button', { name: '多选' }));
    await click(within(rowOf()!).getByRole('button', { name: /示例舞蹈/ }));
    await click(screen.getByRole('button', { name: '删除所选' }));
    await click(within(screen.getByRole('dialog', { name: '删除 1 个动作？' })).getByRole('button', { name: '取消' }));
    expect(screen.getByRole('toolbar', { name: '多选' }).textContent).toContain('已选1个');
    expect(bridge.character.removeMotion).not.toHaveBeenCalled();
  });

  it('drops an open rename and the picks when the character changes, so neither acts on the new one', async () => {
    const onRemove = vi.fn();
    const table = (character: string) => <MotionTable groups={GROUPS} sel="" onSel={() => {}} library={lib(character)} onRemove={onRemove} offline={false} lock={false} />;
    const { rerender } = render(table('si'));
    await click(screen.getByRole('button', { name: '多选' }));
    await click(within(rowOf()!).getByRole('button', { name: /示例舞蹈/ }));
    await click(screen.getByRole('button', { name: '重命名' }));
    expect(screen.getByRole('dialog', { name: '重命名' })).toBeTruthy();
    rerender(table('cedar'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('全选 picks only the rows a search leaves on screen, and 删除所选 hands over only those', async () => {
    const onRemove = vi.fn();
    const RUN: ImportedMotionEntry = { ...BVH, id: 'bvh_run', clip: 'imported_bvh_run', title: '跑步' };
    const groups: MotionGroup[] = [{ key: 'idle', name: '待机', rows: [GROUPS[0]!.rows[0]!, { a: { id: RUN.id, label: RUN.title, enabled: true, section: 'idle', durationS: 3 }, no: '02' }] }];
    render(<MotionTable groups={groups} sel="" onSel={() => {}} library={{ ...lib('si'), byId: { [ID]: BVH, [RUN.id]: RUN } }} onRemove={onRemove} offline={false} lock={false} />);
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索动作' }), { target: { value: '跑步' } }));
    expect(Array.from(document.querySelectorAll('[data-motion]')).map((r) => r.getAttribute('data-motion'))).toEqual([RUN.id]);
    await click(screen.getByRole('button', { name: '多选' }));
    await click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByRole('toolbar', { name: '多选' }).textContent).toContain('已选1个');
    await click(screen.getByRole('button', { name: '删除所选' }));
    expect(onRemove).toHaveBeenCalledWith([RUN.id]);
  });
});
