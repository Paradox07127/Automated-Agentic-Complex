import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackageCandidate } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { usePackageImport } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import type { Toast } from '../../src/shell/feedback';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

const noop = () => {};
const src = (file: string) => ({ source: `/picked/${file}`, file });
const none = { installedImports: { outfits: 0, motions: 0 }, outfitsLeft: [], ownModel: false };
const CANDIDATES: PackageCandidate[] = [
  { index: 0, ...src('aurora'), id: 'aurora', name: '新角色', incomingVersion: '1.0.0', installedVersion: null, relation: 'new', ...none },
  { index: 1, ...src('si'), id: 'si', name: '较新', incomingVersion: '1.2.2', installedVersion: '1.2.1', relation: 'newer', ...none },
  { index: 2, ...src('voice_a'), id: 'voice_a', name: '较旧', incomingVersion: '1.0.0', installedVersion: '1.1.0', relation: 'older', ...none },
  { index: 3, ...src('cedar'), id: 'cedar', name: '同版本', incomingVersion: '2.0.0', installedVersion: '2.0.0', relation: 'same_version_different_content', ...none },
  { index: 4, ...src('dahlia'), id: 'dahlia', name: '已装', incomingVersion: '1.0.0', installedVersion: '1.0.0', relation: 'same', ...none },
  { index: 5, ...src('notes.acchar'), error: 'missing_character_definition' },
];

let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  // 导入文件夹 is there where the open panel takes files or folders, not both.
  bridge = createFakeBridge({ surface: 'main', still: true, capabilities: { filesOrFolderPicker: false } });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = (i: number) => document.querySelector(`[data-package="${i}"]`) as HTMLElement;
const replace = (i: number) => within(row(i)).queryByRole('switch');

describe('the import confirm', () => {
  it('installs a new package as is, replaces a newer one, leaves older and same-version ones off with the reason, and skips the rest', async () => {
    const { dialog, installed } = await confirm(CANDIDATES);
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(6);
    expect(replace(0)).toBeNull();
    expect(row(0).textContent).toContain('新角色');
    expect(replace(1)?.getAttribute('aria-checked')).toBe('true');
    expect(row(1).textContent).toContain('当前 1.2.1 → 1.2.2');
    expect(replace(2)?.getAttribute('aria-checked')).toBe('false');
    expect(row(2).textContent).toContain('低于已安装版本');
    expect(replace(3)?.getAttribute('aria-checked')).toBe('false');
    expect(row(3).textContent).toContain('版本相同、内容不同');
    // The same package again is skipped by the install, so it has no switch.
    expect(replace(4)).toBeNull();
    expect(row(4).textContent).toContain('当前 1.0.0 → 1.0.0');
    expect(replace(5)).toBeNull();
    expect(row(5).textContent).toContain('notes.acchar');
    expect(row(5).textContent).toContain('角色包缺少角色定义文件');
    // The new one and the newer one.
    expect(within(dialog).getByRole('button', { name: '导入 2 个' })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较旧' }));
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }));
    await click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    expect(installed()).toEqual([{ index: 0, replace: false }, { index: 2, replace: true }]);
  });

  it('leaves 覆盖 off for a character made from the user\'s own model, however new the package, and says what it deletes', async () => {
    const { dialog } = await confirm([CANDIDATES[0]!, { ...CANDIDATES[1]!, ownModel: true } as PackageCandidate, { ...CANDIDATES[2]!, relation: 'damaged', ownModel: true } as PackageCandidate]);
    expect(replace(1)?.getAttribute('aria-checked')).toBe('false');
    for (const at of [1, 2]) expect(row(at).textContent).toContain('会换掉你自己的模型，留着用来重做的原文件也会删除');
    expect(within(dialog).getByRole('button', { name: '导入 1 个' })).toBeTruthy();
  });

  it('names an outfit the update would leave behind and leaves 覆盖 off until its folder is chosen or the user turns it on', async () => {
    const { dialog } = await confirm([{ ...CANDIDATES[1]!, index: 0, installedImports: { outfits: 2, motions: 0 }, outfitsLeft: [{ id: 'mod_ink', name: '水墨' }] } as PackageCandidate]);
    const on = () => within(dialog).getByRole('switch').getAttribute('aria-checked');
    expect(dialog.textContent).toContain('「水墨」搬不到新版本，需要原来的模组文件夹');
    expect(on()).toBe('false');
    const folder = vi.spyOn(bridge.character, 'outfitFolder').mockResolvedValueOnce({ ok: false, reason: 'cancelled' })
      .mockResolvedValue({ ok: true, appearance: { id: 'mod_ink', name: '水墨' }, warnings: [] });
    const key = () => within(dialog).queryByRole('button', { name: '选择文件夹…' });
    await click(key()!);
    expect([on(), key() !== null]).toEqual(['false', true]);
    await click(key()!);
    expect(folder).toHaveBeenLastCalledWith('si', 'mod_ink');
    expect([on(), key()]).toEqual(['true', null]);
  });
});

function Harness({ toast = noop, onChanged = noop }: { toast?: Toast; onChanged?: (ids: string[]) => void }) {
  const flow = usePackageImport(toast, onChanged);
  return (
    <>
      <button type="button" onClick={() => flow.start()}>
        开始
      </button>
      {flow.node}
    </>
  );
}

/** `character.import` answering the inspection with `candidates`, and the packages' start with `results`. */
function answer(candidates: PackageCandidate[], results: unknown[]) {
  return vi.spyOn(bridge.character, 'import').mockImplementation((async (request: { step: string }) =>
    request.step === 'inspect' ? { ok: true, task: 't1', files: [], packages: candidates } : { ok: true, results }) as never);
}

/** The request of each `character.import` call. */
const requests = (spy: ReturnType<typeof answer>) => (spy.mock.calls as unknown[][]).map((c) => c[0]);

/** The import flow's confirm for a check that found `candidates`; `installed()` is the last install request's items. */
async function confirm(candidates: PackageCandidate[]) {
  const calls = answer(candidates, []);
  render(<Harness />);
  await click(screen.getByRole('button', { name: '开始' }));
  const dialog = await screen.findByRole('dialog');
  return { dialog, installed: () => (requests(calls).at(-1) as { items?: unknown }).items };
}

describe('usePackageImport', () => {
  it('asks before repairing a damaged package with the same version', async () => {
    const candidate = { index: 0, ...src('si'), id: 'si', name: '损坏角色',
      incomingVersion: '1.0.0', installedVersion: '1.0.0', relation: 'damaged', ...none } as const;
    const calls = answer([candidate], [{ index: 0, source: '/picked/si', name: '损坏角色', id: 'si', outcome: 'installed' }]);
    render(<Harness />);
    await click(screen.getByRole('button', { name: '开始' }));
    const dialog = await screen.findByRole('dialog', { name: '导入「损坏角色」' });
    const repair = within(dialog).getByRole('switch', { name: '修复已安装角色包：损坏角色' });
    expect(repair.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(dialog).getByRole('button', { name: '导入' }));
    expect(requests(calls)).toEqual([{ step: 'inspect', folder: false }]);
    fireEvent.click(repair);
    await click(within(dialog).getByRole('button', { name: '导入' }));
    expect(requests(calls).at(-1)).toEqual({ step: 'start', task: 't1', items: [{ index: 0, replace: true }] });
  });

  it('asks about a batch, then lists each failure with its reason', async () => {
    answer(CANDIDATES, [
      { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'failed', reason: 'invalid_package', detail: 'body.bin' },
      { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'failed', reason: 'failed', detail: '角色包校验未通过' },
      { index: 4, source: '/picked/dahlia', name: '已装', id: 'dahlia', outcome: 'skipped', reason: 'same' },
    ]);
    const toast = vi.fn();
    render(<Harness toast={toast} />);
    await click(screen.getByRole('button', { name: '开始' }));
    const dialog = await screen.findByRole('dialog', { name: '导入 6 个文件' });
    await click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 0、跳过 4、失败 2；新角色：角色包内容损坏或格式不对，重新导入这个角色包；较新：角色包校验未通过', { severity: 'danger' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reads the roster again and warns when an install could not be confirmed on disk', async () => {
    answer(CANDIDATES.slice(0, 1), [{ index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'failed', reason: 'catalog_sync_unconfirmed' }]);
    const toast = vi.fn();
    const changed = vi.fn();
    render(<Harness toast={toast} onChanged={changed} />);
    await click(screen.getByRole('button', { name: '开始' }));
    await click(within(await screen.findByRole('dialog', { name: '导入「新角色」' })).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(changed).toHaveBeenCalledWith([]));
    expect(toast).toHaveBeenCalledWith('成功 0、跳过 0、失败 0、同步待确认 1；新角色：角色库已更新，但没能确认写入磁盘。重启应用后若这次变更不见了，请再导入或删除一次', { severity: 'warning' });
  });

  it('names each import the new package could not take in the result', async () => {
    answer(CANDIDATES.slice(1, 2), [{ index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed', notCarriedOver: ['雨衣', '跳舞'], chainEditsNotCarriedOver: 2 }]);
    render(<Harness />);
    await click(screen.getByRole('button', { name: '开始' }));
    const dialog = await screen.findByRole('dialog', { name: '导入「较新」' });
    await click(within(dialog).getByRole('button', { name: '导入' }));
    const made = await screen.findByRole('dialog', { name: '「较新」已导入' });
    expect(made.textContent).toContain('「雨衣」没能带过来');
    expect(made.textContent).toContain('「跳舞」没能带过来');
    expect(made.textContent).toContain('有 2 条动作编排的修改没能带过来，可在「角色 › 动作编排」里重新调整');
  });
});

/** The character page on 总览, then 角色管理 from its nine-grid key; the list. */
async function openManage() {
  const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  // Found outside act: inside its scope React holds the page's effect updates until the scope ends, so the key never comes.
  const key = await screen.findByRole('button', { name: '全部角色' });
  await click(key);
  await click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' }));
  return within(await screen.findByRole('region', { name: '角色管理' }));
}

describe('the character page', () => {
  it('imports a folder from 角色管理, through the page to the inspection', async () => {
    const inspect = vi.spyOn(bridge.character, 'import');
    window.location.hash = '#/character?still=1';
    const pane = await openManage();
    const folder = pane.getByRole('button', { name: '导入文件夹…' });
    await click(folder);
    expect(inspect).toHaveBeenCalledWith({ step: 'inspect', folder: true }, undefined);
    const dialog = await screen.findByRole('dialog', { name: '导入 5 个文件' });
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(5);
  });

  it('uninstalls a character from 角色管理 after a confirm and reads the roster again', async () => {
    const roster = await bridge.character.list();
    const other = roster.find((c) => !c.active)!, cur = roster.find((c) => c.active)!;
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: true });
    const list = vi.spyOn(bridge.character, 'list');
    const pane = await openManage();
    await click(pane.getByRole('button', { name: `卸载 ${cur.name}` }));
    const ask = screen.getByRole('alertdialog', { name: `卸载 ${cur.name}？` });
    expect(ask.textContent).toContain('卸载前会先切换到其他角色');
    await click(within(ask).getByRole('button', { name: '取消' }));
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([]);
    await click(screen.getByRole('button', { name: `卸载 ${other.name}` }));
    const reads = list.mock.calls.length;
    await click(within(screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` })).getByRole('button', { name: '卸载' }));
    expect(remove).toHaveBeenCalledWith(other.id, false, false);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    // 同时删除…的记忆和状态 is off by default; on, the uninstall asks agentd to delete them too.
    await click(screen.getByRole('button', { name: `卸载 ${other.name}` }));
    const again = screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` });
    const forget = within(again).getByRole('switch', { name: `同时删除 ${other.name} 的记忆、状态，以及你导入的外观和动作（记忆和状态无法撤销）` });
    expect(forget.getAttribute('aria-checked')).toBe('false');
    await click(forget);
    await click(within(again).getByRole('button', { name: '卸载' }));
    expect(remove).toHaveBeenLastCalledWith(other.id, true, false);
  });

  it('uninstalls the chosen ones of 多选 after one confirm, one call each with the same 删除 | 保留', async () => {
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: true });
    const pane = await openManage();
    await click(pane.getByRole('button', { name: '多选' }));
    for (const name of ['佩丽卡', '陈千语']) await click(pane.getByRole('checkbox', { name }));
    await click(pane.getByRole('button', { name: '卸载所选' }));
    const ask = within(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' }));
    expect(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' }).querySelector('[data-part="alarm"]')?.textContent).toBe('角色包将从本机删除；7 天内、下次改动前可以撤销');
    expect(ask.getByText(/^不能再撤销时释放 422 MB。所选角色的记忆将统一保留或一并删除。$/)).toBeTruthy();
    expect(ask.getByRole('list', { name: '要卸载的角色' }).textContent).toBe('佩丽卡276 MB陈千语146 MB');
    const keep = ask.getByRole('radio', { name: '保留' });
    expect(keep.getAttribute('aria-checked')).toBe('true');
    await click(ask.getByRole('radio', { name: '删除' }));
    await click(ask.getByRole('button', { name: '卸载 2 个' }));
    await waitFor(() => expect(screen.getByText('已卸载 2/2 个角色')).toBeTruthy());
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([['voice_a', true, false], ['cedar', true, true]]);
  });

  it('reports the one that failed in the batch summary while the others are removed, hers last', async () => {
    const real = bridge.character.removePackage.bind(bridge.character);
    const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request, forget) =>
      request === 'voice_a' ? { ok: false, reason: 'package_busy: in use' } : real(request, forget));
    const pane = await openManage();
    await click(pane.getByRole('button', { name: '多选' }));
    await click(screen.getByRole('button', { name: '全选' }));
    await click(pane.getByRole('button', { name: '卸载所选' }));
    const ask = screen.getByRole('alertdialog', { name: '卸载 3 个角色？' });
    expect(ask.textContent).toContain('这是全部角色，卸载后桌面上不再显示角色。');
    await click(within(ask).getByRole('button', { name: '卸载 3 个' }));
    const sum = await screen.findByText(/^已卸载 2\/3 个角色；佩丽卡：/);
    expect(sum.closest('[role="alert"]')).not.toBeNull();
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([['voice_a', false, false], ['cedar', false, false], ['si', false, true]]);
    await waitFor(() => expect(pane.getAllByRole('listitem').map((r) => r.textContent?.slice(0, 3))).toEqual(['佩丽卡']));
  });

  it('counts only the healthy ones of a batch in 同时删除, and offers none for damaged ones only', async () => {
    const roster = await bridge.character.list();
    vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => (c.active ? c : { ...c, damaged: true })));
    const pane = await openManage();
    await click(pane.getByRole('button', { name: '多选' }));
    await click(screen.getByRole('button', { name: '全选' }));
    await click(pane.getByRole('button', { name: '卸载所选' }));
    const all = within(screen.getByRole('alertdialog', { name: '卸载 3 个角色？' }));
    expect(all.getByRole('radiogroup', { name: '同时删除这 1 个角色的记忆、状态，以及你导入的外观和动作（记忆和状态无法撤销）' })).toBeTruthy();
    await click(all.getByRole('button', { name: '取消' }));
    await click(pane.getByRole('checkbox', { name: '祀' }));
    await click(pane.getByRole('button', { name: '卸载所选' }));
    expect(within(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' })).queryByRole('radiogroup')).toBeNull();
  });

  it('reads the roster again and warns when a removal could not be confirmed on disk', async () => {
    const other = (await bridge.character.list()).find((c) => !c.active)!;
    const real = bridge.character.removePackage.bind(bridge.character);
    vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request, forget) => {
      const done = await real(request, forget);
      return typeof request === 'string' ? { ok: false, reason: 'catalog_sync_unconfirmed' } : done;
    });
    const pane = await openManage();
    await click(pane.getByRole('button', { name: `卸载 ${other.name}` }));
    await click(within(screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` })).getByRole('button', { name: '卸载' }));
    expect(await screen.findByText('角色库已更新，但没能确认写入磁盘。重启应用后若这次变更不见了，请再导入或删除一次')).toBeTruthy();
    await waitFor(() => expect(pane.queryByRole('button', { name: `卸载 ${other.name}` })).toBeNull());
  });

  it('an export lists what the user added, all ticked, and leaves out what is unticked; without any it asks nothing', async () => {
    const items = [{ kind: 'outfit' as const, id: 'mod_1', name: '夏装' }, { kind: 'dance' as const, id: 'mmd_1', name: '极乐净土' }, { kind: 'music' as const, id: 'mmd_1', name: '极乐净土' }];
    const contents = vi.spyOn(bridge.character, 'exportContents').mockResolvedValue({ ok: true, items, voice: true });
    const save = vi.spyOn(bridge.character, 'exportPackage').mockResolvedValue({ ok: true, file: '/out.acchar' });
    const pane = await openManage();
    const start = pane.getAllByRole('button', { name: /^导出 / })[0]!;
    await click(start);
    const dialog = within(screen.getByRole('dialog'));
    const [outfit, dance, music] = dialog.getAllByRole<HTMLInputElement>('checkbox');
    expect([outfit!.checked, dance!.checked, music!.checked]).toEqual([true, true, true]);
    await click(outfit!);
    await click(dance!);
    // No dance, no music to it.
    expect([music!.checked, music!.disabled]).toEqual([false, true]);
    await click(dialog.getByRole('button', { name: '导出' }));
    expect(save.mock.lastCall![1]).toEqual([{ kind: 'outfit', id: 'mod_1' }, { kind: 'dance', id: 'mmd_1' }]);
    expect(await screen.findByText('已导出到 /out.acchar，不含声线')).toBeTruthy();
    contents.mockResolvedValue({ ok: true, items: [], voice: false });
    await click(start);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.lastCall![1]).toEqual([]);
  });

  it('marks only the damaged role and delegates its scoped confirmation to the shell', async () => {
    const roster = await bridge.character.list();
    const other = roster.find((c) => !c.active)!;
    vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => c.id === other.id ? { ...c, damaged: true } : c));
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: false, reason: 'cancelled' });
    const pane = await openManage();
    expect(pane.getByText('角色包损坏')).toBeTruthy();
    expect(pane.queryByRole('button', { name: `导出 ${other.name}` })).toBeNull();
    await click(pane.getByRole('button', { name: `卸载 ${other.name}` }));
    expect(remove).toHaveBeenCalledWith({ id: other.id, damaged: true });
    expect(screen.queryByRole('switch', { name: `同时删除 ${other.name} 的记忆、状态，以及你导入的外观和动作（记忆和状态无法撤销）` })).toBeNull();
  });

  it('reports the unfinished phase and retries the same authorization after the roster no longer contains that character', async () => {
    const [other] = (await bridge.character.list()).filter((c) => !c.active);
    const { id, name } = other!;
    const intent = 'd36d45b1-e291-46ea-8215-5933cf6f4091';
    const realRemove = bridge.character.removePackage.bind(bridge.character);
    const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request, forget) => {
      if (typeof request !== 'string') {
        if ('recover' in request) return { ok: true, cleanups: [] };
        return { ok: true, cleanup: { id, intent, stage: 'complete' } };
      }
      await realRemove(request, forget);
      return { ok: true, cleanup: { id, intent, stage: 'state' } };
    });
    const pane = await openManage();
    await click(pane.getByRole('button', { name: `卸载 ${name}` }));
    const confirm = within(screen.getByRole('alertdialog', { name: `卸载 ${name}？` }));
    await click(confirm.getByRole('switch'));
    await click(confirm.getByRole('button', { name: '卸载' }));
    expect(await screen.findByText(`已卸载 ${name}，普通记忆已清理，状态仍待清理`)).toBeTruthy();
    expect((await bridge.character.list()).some((c) => c.id === id)).toBe(false);
    await click(screen.getByRole('button', { name: '重试清理' }));
    expect(remove).toHaveBeenLastCalledWith({ id, intent });
    expect(await screen.findByText(`${name} 的卸载清理，普通记忆和状态已清理`)).toBeTruthy();
  });

  it('only the latest of two inspections shows, with its own 覆盖 choices', async () => {
    const first: PackageCandidate[] = [{ index: 0, ...src('si'), id: 'si', name: '较新', incomingVersion: '1.2.2', installedVersion: '1.2.1', relation: 'newer', ...none }];
    const second: PackageCandidate[] = [{ index: 0, ...src('voice_a'), id: 'voice_a', name: '较旧', incomingVersion: '1.0.0', installedVersion: '1.1.0', relation: 'older', ...none }];
    const answers: Array<(r: unknown) => void> = [];
    vi.spyOn(bridge.character, 'import').mockImplementation((() => new Promise((r) => answers.push(r))) as never);
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '开始' }));
    // The first picker is back; its inspection still runs.
    act(() => void window.dispatchEvent(new Event('focus')));
    fireEvent.click(screen.getByRole('button', { name: '开始' }));
    await act(async () => answers[0]!({ ok: true, task: 't1', files: [], packages: first }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => answers[1]!({ ok: true, task: 't2', files: [], packages: second }));
    expect(row(0).textContent).toContain('较旧');
    expect(replace(0)?.getAttribute('aria-checked')).toBe('false');
  });
});
