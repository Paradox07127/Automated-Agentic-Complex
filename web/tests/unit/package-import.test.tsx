// 角色包导入：确认对话框按 relation 给默认勾选，只有一个新角色时不问直接装，导入中「+」禁用、舞台盖进度遮罩，名字块写版本号。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportState, PackageCandidate, PackageImportRequest } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { CharKeys, HeadStrip } from '../../src/pages/character/HeadStrip';
import { Manage, type ManageProps } from '../../src/pages/character/Manage';
import { usePackageImport } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import { Stage } from '../../src/pages/character/Stage';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';

const noop = () => {};
const src = (file: string) => ({ source: `/picked/${file}`, file });
const none = { installedImports: { outfits: 0, motions: 0 } };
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
    expect(row(5).textContent).toContain('缺少 character.json');
    // The new one and the newer one.
    expect(within(dialog).getByRole('button', { name: '导入 2 个' })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较旧' }));
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }));
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    expect(installed()).toEqual([{ index: 0, replace: false }, { index: 2, replace: true }]);
  });

  it('says which of the user\'s imports a replace carries onto the new package, while 覆盖 is on', async () => {
    const imported = (i: number, outfits: number, motions: number) => ({ ...CANDIDATES[i]!, installedImports: { outfits, motions } }) as PackageCandidate;
    await confirm([imported(1, 2, 1), imported(2, 0, 3), imported(3, 0, 0)]);
    expect(row(1).textContent).toContain('你导入的 2 套服装、1 个动作将自动迁移至新版本');
    expect(row(2).textContent).toContain('低于已安装版本');
    expect(row(2).textContent).not.toContain('你导入的');
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较旧' }));
    expect(row(2).textContent).toContain('低于已安装版本；你导入的 3 个动作将自动迁移至新版本');
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：同版本' }));
    expect(row(3).textContent).not.toContain('你导入的');
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }));
    expect(row(1).textContent).not.toContain('你导入的');
  });

  it('has nothing to import when every package is installed or unreadable', async () => {
    await confirm(CANDIDATES.slice(4));
    expect(screen.getByRole('button', { name: /^导入 \d+ 个$/ }).getAttribute('aria-disabled')).toBe('true');
  });
});

function Harness({ toast, onInstalled, folder = false }: { toast: (m: string, o?: unknown) => void; onInstalled: () => void; folder?: boolean }) {
  const flow = usePackageImport(toast, onInstalled);
  return (
    <>
      <button type="button" onClick={() => flow.start(folder)}>
        开始
      </button>
      {flow.node}
    </>
  );
}

/** `character.importPackage` answering the check with `candidates` and the install with `results`. */
function answer(candidates: PackageCandidate[], results: unknown[]) {
  return vi.spyOn(bridge.character, 'importPackage').mockImplementation((async (request: PackageImportRequest) =>
    request.step === 'check' ? { ok: true, token: 't1', candidates } : { ok: true, results }) as never);
}

/** The request of each `character.importPackage` call; the op's declared form takes none. */
const requests = (spy: ReturnType<typeof answer>) => (spy.mock.calls as unknown[][]).map((c) => c[0]);

/** The import flow's confirm for a check that found `candidates`; `installed()` is the last install request's items. */
async function confirm(candidates: PackageCandidate[]) {
  const calls = answer(candidates, []);
  render(<Harness toast={noop} onInstalled={noop} />);
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
  const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
  return { dialog, installed: () => (requests(calls).at(-1) as { items?: unknown }).items };
}

describe('usePackageImport', () => {
  it('installs a single new package without asking and sums it up', async () => {
    const calls = answer([CANDIDATES[0]!], [{ index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'installed' }]);
    const toast = vi.fn();
    const installed = vi.fn();
    render(<Harness toast={toast} onInstalled={installed} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 1、跳过 0、失败 0'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests(calls)).toEqual([{ step: 'check', folder: false }, { step: 'install', token: 't1', items: [{ index: 0, replace: false }] }]);
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it('asks before repairing a damaged package with the same version', async () => {
    const candidate = { index: 0, ...src('si'), id: 'si', name: '损坏角色',
      incomingVersion: '1.0.0', installedVersion: '1.0.0', relation: 'damaged', ...none } as const;
    const calls = answer([candidate], [{ index: 0, source: '/picked/si', name: '损坏角色', id: 'si', outcome: 'installed' }]);
    render(<Harness toast={noop} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    const repair = within(dialog).getByRole('switch', { name: '修复已安装角色包：损坏角色' });
    expect(repair.getAttribute('aria-checked')).toBe('false');
    expect(requests(calls)).toEqual([{ step: 'check', folder: false }]);
    fireEvent.click(repair);
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    expect(requests(calls).at(-1)).toEqual({ step: 'install', token: 't1', items: [{ index: 0, replace: true }] });
  });

  it('names an install failure from character_tool by the shared table, and an unknown code as the import not finishing', async () => {
    answer(CANDIDATES, [
      { index: 0, source: '/picked/aurora', name: '甲', id: 'aurora', outcome: 'failed', reason: 'missing_or_escaping_file' },
      { index: 1, source: '/picked/si', name: '乙', id: 'si', outcome: 'failed', reason: 'runtime_symlink: runtime/link' },
      { index: 2, source: '/picked/x', name: '丙', id: 'x', outcome: 'failed', reason: 'invalid_package: KeyError: inventory' },
      { index: 3, source: '/picked/y', name: '丁', id: 'y', outcome: 'failed', reason: 'quota_exceeded: disk full' },
    ]);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} folder />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      '成功 0、跳过 0、失败 4；甲：角色包缺少文件，或有文件指向包外，重新导入这个角色包；乙：角色包里有链接或快捷方式，换一个不含链接的角色包再导入'
      + '；丙：角色包内容损坏或格式不对，重新导入这个角色包；丁：导入流程未能完成该操作（代码 quota_exceeded），请查看日志详情', { severity: 'danger', persistent: true }));
  });

  it('asks about a batch, then lists each failure with its reason', async () => {
    const calls = answer(CANDIDATES, [
      { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'installed' },
      { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'failed', reason: '角色包校验未通过' },
      { index: 4, source: '/picked/dahlia', name: '已装', id: 'dahlia', outcome: 'skipped', reason: 'same' },
    ]);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} folder />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    expect(requests(calls)).toEqual([{ step: 'check', folder: true }]);
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 1、跳过 1、失败 1；较新：角色包校验未通过', { severity: 'danger', persistent: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('warns of each import the new package could not take', async () => {
    answer(CANDIDATES.slice(1, 2), [{ index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed', notCarriedOver: ['雨衣', '跳舞'] }]);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 1、跳过 0、失败 0；「雨衣」未能迁移至新版本；「跳舞」未能迁移至新版本',
      { severity: 'warning', persistent: true }));
  });

  it.each([false, true])('refreshes the roster after an unconfirmed sync with a confirmed install %s', async (mixed) => {
    const uncertain = { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'failed', reason: 'catalog_sync_unconfirmed' };
    const confirmed = { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed' };
    answer(mixed ? CANDIDATES.slice(0, 2) : CANDIDATES.slice(0, 1), mixed ? [uncertain, confirmed] : [uncertain]);
    const toast = vi.fn();
    const changed = vi.fn();
    render(<Harness toast={toast} onInstalled={changed} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    if (mixed) {
      const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
      await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    }
    await waitFor(() => expect(changed).toHaveBeenCalledWith(mixed ? ['si'] : []));
    expect(toast).toHaveBeenCalledWith(
      `成功 ${mixed ? 1 : 0}、跳过 0、失败 0、同步待确认 1；新角色：角色库变更已可见，磁盘同步尚未确认`,
      { severity: 'warning', persistent: true },
    );
  });
});

describe('the heads row and 角色管理', () => {
  const MB = 1024 ** 2;
  const ROSTER = [
    { id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: [], bytes: 411 * MB },
    { id: 'jia', name: '佩丽卡', en: 'JIA', active: false, voice: true, appearances: [], bytes: 276 * MB },
    { id: 'ding', name: '示例丁', en: 'DING', active: false, voice: true, appearances: [], bytes: 388 * MB },
    { id: 'ji', name: '示例己', en: 'JI', active: false, voice: true, appearances: [], damaged: true },
  ];
  const props: ManageProps = { roster: ROSTER, current: 'si', pending: null, offline: false, backoff: null, onRestart: noop, onBack: noop, importing: false, onPick: noop, onImport: noop };
  const manage = () => within(screen.getByRole('region', { name: '角色管理' }));

  it('has no 「+」 in the row; the nine-grid key pops every head, a head switches, 管理 opens 角色管理', () => {
    const onManage = vi.fn();
    const onPick = vi.fn();
    render(<HeadStrip roster={ROSTER} current="si" pending={null} offline={false} importing={false} onPick={noop} />);
    render(<CharKeys roster={ROSTER} current="si" pending={null} offline={false} importing={false} onPick={onPick} onManage={onManage} bare={false} onBare={noop} />);
    expect(within(screen.getByRole('group', { name: '角色头像' })).queryByRole('button', { name: '导入角色包' })).toBeNull();
    const key = screen.getByRole('button', { name: '全部角色' });
    fireEvent.click(key);
    const pop = () => within(screen.getByRole('dialog', { name: '全部角色' }));
    // Heads and names only: no size, export or uninstall.
    expect(pop().getAllByRole('button').map((b) => b.textContent)).toEqual(['管理', '祀', '佩丽卡', '示例丁', '示例己']);
    expect(pop().getByRole('button', { name: '祀' }).getAttribute('aria-current')).toBe('true');
    expect((pop().getByRole('button', { name: '示例己' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pop().getByRole('button', { name: '佩丽卡' }));
    expect(onPick).toHaveBeenCalledWith(ROSTER[1]);
    expect(screen.queryByRole('dialog', { name: '全部角色' })).toBeNull();
    fireEvent.click(key);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全部角色' })).toBeNull();
    expect(document.activeElement).toBe(key);
    fireEvent.click(key);
    fireEvent.click(pop().getByRole('button', { name: '管理' }));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '全部角色' })).toBeNull();
  });

  it('goes back to 总览 from 角色管理 with its back key or Esc, while Esc in 多选 only leaves 多选', () => {
    const onBack = vi.fn();
    render(<Manage {...props} onRemove={noop} onBack={onBack} />);
    fireEvent.click(manage().getByRole('button', { name: '返回总览' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(2);
    fireEvent.click(manage().getByRole('button', { name: '多选' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onBack).toHaveBeenCalledTimes(2);
    expect(manage().queryByRole('toolbar', { name: '多选' })).toBeNull();
  });

  it('keeps 导入角色包… and 导入文件夹… off during a switch or an import and says why, and on while she is not running', () => {
    const onImport = vi.fn();
    const healthy = ROSTER.filter((c) => !c.damaged);
    const { rerender } = render(<Manage {...props} roster={healthy} pending="si" onImport={onImport} />);
    const keys = () => ['导入角色包…', '导入文件夹…'].map((name) => manage().getByRole('button', { name }));
    for (const k of keys()) {
      expect([k.getAttribute('aria-disabled'), k.title]).toEqual(['true', '正在切换']);
      fireEvent.click(k);
    }
    expect(onImport).not.toHaveBeenCalled();
    rerender(<Manage {...props} roster={healthy} importing onImport={onImport} />);
    expect(keys().map((k) => [k.getAttribute('aria-disabled'), k.title])).toEqual([['true', '导入中'], ['true', '导入中']]);
    rerender(<Manage {...props} roster={healthy} offline onImport={onImport} />);
    expect(keys().map((k) => k.getAttribute('aria-disabled'))).toEqual([null, null]);
    fireEvent.click(keys()[1]!);
    expect(onImport).toHaveBeenCalledWith(true);
  });

  it('lists each package with its size and the total, and offers 重新导入 in place of 导出 on a damaged one', () => {
    const onImport = vi.fn();
    render(<Manage {...props} onImport={onImport} onExport={noop} onRemove={noop} />);
    expect(screen.getByText('1.0 GB').parentElement?.textContent).toBe('共占用 1.0 GB');
    expect(manage().getAllByRole('listitem').map((r) => r.textContent)).toEqual([
      '祀SI进行中在桌面411 MB导出卸载…', '佩丽卡JIA276 MB导出卸载…', '示例丁DING388 MB导出卸载…', '示例己JI—角色包损坏重新导入—卸载…',
    ]);
    expect(manage().queryByRole('button', { name: '导出 示例己' })).toBeNull();
    fireEvent.click(manage().getByRole('button', { name: '重新导入 示例己' }));
    expect(onImport).toHaveBeenCalledWith();
    expect((manage().getByTitle('角色包损坏，可重新导入修复') as HTMLButtonElement).disabled).toBe(true);
  });

  it('counts the chosen ones and what they free in 多选, and leaves it with Esc or 取消选择', async () => {
    const onRemove = vi.fn();
    render(<Manage {...props} onRemove={onRemove} />);
    fireEvent.click(manage().getByRole('button', { name: '多选' }));
    const bar = () => within(screen.getByRole('toolbar', { name: '多选' }));
    expect(bar().getByRole('status').textContent).toBe('已选0/4');
    expect(bar().getByRole('button', { name: '卸载所选' }).getAttribute('aria-disabled')).toBe('true');
    for (const name of ['佩丽卡', '示例丁', '示例己']) fireEvent.click(manage().getByRole('checkbox', { name }));
    expect(bar().getByRole('status').textContent).toBe('已选3/4│ 释放 664 MB');
    fireEvent.click(bar().getByRole('button', { name: '全选' }));
    expect(bar().getByRole('status').textContent).toBe('已选4/4│ 释放 1.0 GB');
    fireEvent.click(manage().getByRole('checkbox', { name: '祀' }));
    fireEvent.click(bar().getByRole('button', { name: '卸载所选' }));
    expect(onRemove.mock.calls[0]![0].map((c: { id: string }) => c.id)).toEqual(['jia', 'ding', 'ji']);
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }));
    expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
    expect(manage().queryByRole('checkbox')).toBeNull();
    fireEvent.click(manage().getByRole('button', { name: '多选' }));
    expect(bar().getByRole('status').textContent).toBe('已选0/4');
    fireEvent.click(bar().getByRole('button', { name: '取消选择' }));
    expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
  });

  it('takes the Esc that leaves 多选, so the shell does not go home with it', async () => {
    render(<Manage {...props} onRemove={noop} />);
    await act(async () => void fireEvent.click(manage().getByRole('button', { name: '多选' })));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => void screen.getByRole('button', { name: '取消选择' }).dispatchEvent(esc));
    expect(screen.queryByRole('toolbar', { name: '多选' })).toBeNull();
    expect(esc.defaultPrevented).toBe(true);
  });
});

describe('the stage while a package installs', () => {
  it('stays clear: the head strip\'s import card shows the progress', async () => {
    let push: (s: ImportState) => void = noop;
    vi.spyOn(bridge.character, 'onImport').mockImplementation((cb) => ((push = cb), noop));
    render(<Stage name="祀" activity={null} offline={false} backoff={null} onRestart={noop} sw={{ phase: 'idle' }} currentName="祀" onRetry={noop} onDismiss={noop} />);
    await act(async () => push({ running: true, kind: 'package', title: '第 2/3 个：祀', stage: 'validate', fraction: 0.5 }));
    expect(screen.queryByRole('status', { name: '正在导入角色包' })).toBeNull();
    expect(document.body.textContent).not.toContain('第 2/3 个：祀');
  });
});

describe('the stage while she is not running', () => {
  it('says the live preview waits, and leaves what settings do to the settings', () => {
    render(<Stage name="祀" activity={null} offline backoff={null} onRestart={noop} sw={{ phase: 'idle' }} currentName="祀" onRetry={noop} onDismiss={noop} />);
    expect(document.body.textContent).toContain('角色进程未运行，实时预览已暂停');
    expect(document.body.textContent).not.toContain('参数设置已暂停');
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
  await act(async () => void fireEvent.click(key));
  await act(async () => void fireEvent.click(within(screen.getByRole('dialog', { name: '全部角色' })).getByRole('button', { name: '管理' })));
  return within(await screen.findByRole('region', { name: '角色管理' }));
}

describe('the character page', () => {
  it('imports a folder from 角色管理, through the page to the check', async () => {
    const check = vi.spyOn(bridge.character, 'importPackage');
    window.location.hash = '#/character?still=1';
    const pane = await openManage();
    const folder = pane.getByRole('button', { name: '导入文件夹…' });
    await act(async () => void fireEvent.click(folder));
    expect(check).toHaveBeenCalledWith({ step: 'check', folder: true });
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(5);
  });

  it('has no separate 导入文件夹 where one panel takes files and folders', async () => {
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, capabilities: { filesOrFolderPicker: true } });
    const pane = await openManage();
    pane.getByRole('button', { name: '导入角色包…' });
    expect(screen.queryByRole('button', { name: '导入文件夹…' })).toBeNull();
  });

  it('uninstalls a character from 角色管理 after a confirm and reads the roster again', async () => {
    const roster = await bridge.character.list();
    const other = roster.find((c) => !c.active)!, cur = roster.find((c) => c.active)!;
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: true });
    const list = vi.spyOn(bridge.character, 'list');
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: `卸载 ${cur.name}` })));
    const ask = screen.getByRole('alertdialog', { name: `卸载 ${cur.name}？` });
    expect(ask.textContent).toContain('卸载前会先切换到其他角色');
    await act(async () => void fireEvent.click(within(ask).getByRole('button', { name: '取消' })));
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([]);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: `卸载 ${other.name}` })));
    const reads = list.mock.calls.length;
    await act(async () => void fireEvent.click(within(screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` })).getByRole('button', { name: '卸载' })));
    expect(remove).toHaveBeenCalledWith(other.id, false);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
    // 同时删除…的记忆和状态 is off by default; on, the uninstall asks agentd to delete them too.
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: `卸载 ${other.name}` })));
    const again = screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` });
    const forget = within(again).getByRole('switch', { name: `同时删除 ${other.name} 的记忆和状态` });
    expect(forget.getAttribute('aria-checked')).toBe('false');
    await act(async () => void fireEvent.click(forget));
    await act(async () => void fireEvent.click(within(again).getByRole('button', { name: '卸载' })));
    expect(remove).toHaveBeenLastCalledWith(other.id, true);
  });

  it('uninstalls the chosen ones of 多选 after one confirm, one call each with the same 删除 | 保留', async () => {
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: true });
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '多选' })));
    for (const name of ['佩丽卡', '陈千语']) await act(async () => void fireEvent.click(pane.getByRole('checkbox', { name })));
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '卸载所选' })));
    const ask = within(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' }));
    expect(screen.getByRole('alertdialog', { name: '卸载 2 个角色？' }).querySelector('[data-part="alarm"]')?.textContent).toBe('角色包将从本机永久删除，无法恢复');
    expect(ask.getByText(/^释放 422 MB。所选角色的记忆将统一保留或一并删除。$/)).toBeTruthy();
    expect(ask.getByRole('list', { name: '要卸载的角色' }).textContent).toBe('佩丽卡276 MB陈千语146 MB');
    const keep = ask.getByRole('radio', { name: '保留' });
    expect(keep.getAttribute('aria-checked')).toBe('true');
    await act(async () => void fireEvent.click(ask.getByRole('radio', { name: '删除' })));
    await act(async () => void fireEvent.click(ask.getByRole('button', { name: '卸载 2 个' })));
    await waitFor(() => expect(screen.getByText('已卸载 2/2 个角色')).toBeTruthy());
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([['voice_a', true], ['cedar', true]]);
  });

  it('reports the one that failed in the batch summary while the others are removed, hers last', async () => {
    const real = bridge.character.removePackage.bind(bridge.character);
    const remove = vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request, forget) =>
      request === 'voice_a' ? { ok: false, reason: 'package_busy: in use' } : real(request, forget));
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '多选' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '全选' })));
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '卸载所选' })));
    const ask = screen.getByRole('alertdialog', { name: '卸载 3 个角色？' });
    expect(ask.textContent).toContain('这是全部角色，卸载后桌面上不再显示角色。');
    await act(async () => void fireEvent.click(within(ask).getByRole('button', { name: '卸载 3 个' })));
    const sum = await screen.findByText(/^已卸载 2\/3 个角色；佩丽卡：/);
    expect(sum.closest('[role="alert"]')).not.toBeNull();
    expect(remove.mock.calls.filter(([id]) => typeof id === 'string')).toEqual([['voice_a', false], ['cedar', false], ['si', false]]);
    await waitFor(() => expect(pane.getAllByRole('listitem').map((r) => r.textContent?.slice(0, 3))).toEqual(['佩丽卡']));
  });

  it('counts only the healthy ones in the batch\'s 同时删除, as a damaged package keeps its memories, and has none for damaged ones only', async () => {
    const roster = await bridge.character.list();
    vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => (c.active ? c : { ...c, damaged: true })));
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '多选' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '全选' })));
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '卸载所选' })));
    const all = within(screen.getByRole('alertdialog', { name: '卸载 3 个角色？' }));
    expect(all.getByRole('radiogroup', { name: '同时删除这 1 个角色的记忆和状态' })).toBeTruthy();
    await act(async () => void fireEvent.click(all.getByRole('button', { name: '取消' })));
    await act(async () => void fireEvent.click(pane.getByRole('checkbox', { name: '祀' })));
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '卸载所选' })));
    const damaged = screen.getByRole('alertdialog', { name: '卸载 2 个角色？' });
    expect(within(damaged).queryByRole('radiogroup')).toBeNull();
  });

  it('marks only the damaged role and delegates its scoped confirmation to the shell', async () => {
    const roster = await bridge.character.list();
    const other = roster.find((c) => !c.active)!;
    vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => c.id === other.id ? { ...c, damaged: true } : c));
    const remove = vi.spyOn(bridge.character, 'removePackage').mockResolvedValue({ ok: false, reason: 'cancelled' });
    const pane = await openManage();
    expect(pane.getByText('角色包损坏')).toBeTruthy();
    expect(pane.queryByRole('button', { name: `导出 ${other.name}` })).toBeNull();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: `卸载 ${other.name}` })));
    expect(remove).toHaveBeenCalledWith({ id: other.id, damaged: true });
    expect(screen.queryByRole('switch', { name: `同时删除 ${other.name} 的记忆和状态` })).toBeNull();
  });

  it('refreshes the roster and warns after a visible removal with unconfirmed sync', async () => {
    const other = (await bridge.character.list()).find((c) => !c.active)!;
    const remove = bridge.character.removePackage.bind(bridge.character);
    vi.spyOn(bridge.character, 'removePackage').mockImplementation(async (request, forget) => {
      const result = await remove(request, forget);
      return typeof request === 'string' && result.ok ? { ok: false, reason: 'catalog_sync_unconfirmed' } : result;
    });
    const list = vi.spyOn(bridge.character, 'list');
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: `卸载 ${other.name}` })));
    const dialog = within(screen.getByRole('alertdialog', { name: `卸载 ${other.name}？` }));
    const reads = list.mock.calls.length;
    await act(async () => void fireEvent.click(dialog.getByRole('button', { name: '卸载' })));
    expect(await screen.findByText('角色库变更已可见，磁盘同步尚未确认')).toBeTruthy();
    expect(list.mock.calls.length).toBeGreaterThan(reads);
  });

  it('keeps the current role empty and makes a healthy role selectable while the renderer is stopped', async () => {
    const roster = await bridge.character.list();
    const damaged = roster[0]!, healthy = roster[1]!;
    vi.spyOn(bridge.character, 'list').mockResolvedValue(roster.map((c) => ({ ...c, active: false, damaged: c === damaged })));
    const runtime = await bridge.app.runtime();
    vi.spyOn(bridge.app, 'runtime').mockResolvedValue({
      ...runtime, character: { ...runtime.character, current: null }, processes: { ...runtime.processes, avatar: {
        ...runtime.processes.avatar, state: 'stopped',
      } },
    });
    vi.spyOn(bridge.app, 'onRuntime').mockReturnValue(noop);
    const select = vi.spyOn(bridge.character, 'switchTo').mockResolvedValue({ ok: true });
    const pane = await openManage();
    await waitFor(() => expect(screen.getAllByRole('button', { name: healthy.name }).length).toBeGreaterThan(0));
    expect(within(screen.getByRole('group', { name: '角色头像' })).queryAllByRole('button', { current: true })).toHaveLength(0);
    const unavailable = pane.getByTitle('角色包损坏，可重新导入修复') as HTMLButtonElement;
    expect(unavailable.disabled).toBe(true);
    await act(async () => void fireEvent.click(pane.getByTitle(`切换到 ${healthy.name}`)));
    const dialog = within(await screen.findByRole('dialog', { name: `切换至 ${healthy.name}？` }));
    expect(dialog.getByText(`资源加载完成后启用 ${healthy.name}。`)).toBeTruthy();
    await act(async () => void fireEvent.click(dialog.getByRole('button', { name: '切换' })));
    expect(select).toHaveBeenCalledWith(healthy.id);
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
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: `卸载 ${name}` })));
    const confirm = within(screen.getByRole('alertdialog', { name: `卸载 ${name}？` }));
    await act(async () => void fireEvent.click(confirm.getByRole('switch')));
    await act(async () => void fireEvent.click(confirm.getByRole('button', { name: '卸载' })));
    expect(await screen.findByText(`已卸载 ${name}，普通记忆已清理，状态仍待清理`)).toBeTruthy();
    expect((await bridge.character.list()).some((c) => c.id === id)).toBe(false);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '重试清理' })));
    expect(remove).toHaveBeenLastCalledWith({ id, intent });
    expect(await screen.findByText(`${name} 的卸载清理，普通记忆和状态已清理`)).toBeTruthy();
  });

  it('exports a character from 角色管理 and says where it went and what it left out', async () => {
    const roster = await bridge.character.list();
    const other = roster.find((c) => !c.active)!;
    const exported = vi.spyOn(bridge.character, 'exportPackage').mockResolvedValue({ ok: true, file: '/Users/demo/Downloads/x.acchar', stripped: 2 });
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: `导出 ${other.name}` })));
    expect(exported).toHaveBeenCalledWith(other.id);
    await waitFor(() => expect(document.body.textContent).toContain('已导出到 /Users/demo/Downloads/x.acchar，本机导入的 2 套外观未包含在导出文件中'));
  });

  it('reads her actions again once her own package was replaced under the same id', async () => {
    const cur = (await bridge.character.list()).find((c) => c.active)!;
    answer([{ index: 0, ...src(cur.id), id: cur.id, name: cur.name, incomingVersion: '9.0.0', installedVersion: '1.0.0', relation: 'newer', ...none }],
      [{ index: 0, source: `/picked/${cur.id}`, name: cur.name, id: cur.id, outcome: 'installed' }]);
    const actions = vi.spyOn(bridge.avatar, 'actions');
    const pane = await openManage();
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '导入角色包…' })));
    const dialog = await screen.findByRole('dialog', { name: /^导入 \d+ 个角色包？$/ });
    const before = actions.mock.calls.length;
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(before));
  });

  it('a check that answers while another one\'s dialog is open shows its own 覆盖 choices', async () => {
    const first: PackageCandidate[] = [{ index: 0, ...src('si'), id: 'si', name: '较新', incomingVersion: '1.2.2', installedVersion: '1.2.1', relation: 'newer', ...none }];
    const second: PackageCandidate[] = [{ index: 0, ...src('voice_a'), id: 'voice_a', name: '较旧', incomingVersion: '1.0.0', installedVersion: '1.1.0', relation: 'older', ...none }];
    const answers: Array<(r: unknown) => void> = [];
    vi.spyOn(bridge.character, 'importPackage').mockImplementation((() => new Promise((r) => answers.push(r))) as never);
    render(<Harness toast={noop} onInstalled={noop} />);
    fireEvent.click(screen.getByRole('button', { name: '开始' }));
    fireEvent.click(screen.getByRole('button', { name: '开始' }));
    await act(async () => answers[0]!({ ok: true, token: 't1', candidates: first }));
    expect(replace(0)?.getAttribute('aria-checked')).toBe('true');
    await act(async () => answers[1]!({ ok: true, token: 't2', candidates: second }));
    expect(row(0).textContent).toContain('较旧');
    expect(replace(0)?.getAttribute('aria-checked')).toBe('false');
  });
});
