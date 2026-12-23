import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldFile, PackageCandidate } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { Manage, type ManageProps } from '../../src/pages/character/Manage';
import manageStyles from '../../src/pages/character/Manage.module.css';
import { usePackageImport } from '../../src/pages/character/PackageImport';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { ToastHost } from '../../src/shell/toast';
import pickStyles from '../../src/ui/game/PickBar.module.css';

const noop = () => {};
const src = (file: string) => ({ source: `/picked/${file}`, file });
const none = { installedImports: { outfits: 0, motions: 0 }, chainsLost: false, ownModel: false };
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
    expect(row(5).textContent).toContain('角色包缺少角色定义文件');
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

  it('leaves 覆盖 off for a character made from the user\'s own model, however new the package, and says what it deletes', async () => {
    const { dialog } = await confirm([CANDIDATES[0]!, { ...CANDIDATES[1]!, ownModel: true } as PackageCandidate, { ...CANDIDATES[2]!, relation: 'damaged', ownModel: true } as PackageCandidate]);
    expect(replace(1)?.getAttribute('aria-checked')).toBe('false');
    for (const at of [1, 2]) expect(row(at).textContent).toContain('会换掉你自己的模型，留着用来重做的原文件也会删除');
    expect(within(dialog).getByRole('button', { name: '导入 1 个' })).toBeTruthy();
  });

  it('warns that the changed motion chains do not come along, while 覆盖 is on', async () => {
    await confirm([{ ...CANDIDATES[1]!, chainsLost: true } as PackageCandidate, CANDIDATES[2]!]);
    expect(row(1).textContent).toContain('动作编排里重建过的改动会丢失');
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较旧' }));
    expect(row(2).textContent).not.toContain('动作编排');
    fireEvent.click(screen.getByRole('switch', { name: '覆盖已安装版本：较新' }));
    expect(row(1).textContent).not.toContain('动作编排');
  });
});

function Harness({ toast, onInstalled, folder = false, leave }: { toast: (m: string, o?: unknown) => void; onInstalled: () => void; folder?: boolean; leave?: (go: () => void) => void }) {
  const flow = usePackageImport(toast, onInstalled, { leave });
  return (
    <>
      <button type="button" onClick={() => flow.start(folder)}>
        开始
      </button>
      {flow.node}
    </>
  );
}

/** `character.import` answering the inspection with `candidates` and `files`, and the packages' start with `results`. */
function answer(candidates: PackageCandidate[], results: unknown[], files: HeldFile[] = []) {
  return vi.spyOn(bridge.character, 'import').mockImplementation((async (request: { step: string }) =>
    request.step === 'inspect' ? { ok: true, task: 't1', files, packages: candidates } : { ok: true, results }) as never);
}

/** The request of each `character.import` call. */
const requests = (spy: ReturnType<typeof answer>) => (spy.mock.calls as unknown[][]).map((c) => c[0]);

/** The import flow's confirm for a check that found `candidates`; `installed()` is the last install request's items. */
async function confirm(candidates: PackageCandidate[]) {
  const calls = answer(candidates, []);
  render(<Harness toast={noop} onInstalled={noop} />);
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
  const dialog = await screen.findByRole('dialog');
  return { dialog, installed: () => (requests(calls).at(-1) as { items?: unknown }).items };
}

describe('usePackageImport', () => {
  it('asks before repairing a damaged package with the same version', async () => {
    const candidate = { index: 0, ...src('si'), id: 'si', name: '损坏角色',
      incomingVersion: '1.0.0', installedVersion: '1.0.0', relation: 'damaged', ...none } as const;
    const calls = answer([candidate], [{ index: 0, source: '/picked/si', name: '损坏角色', id: 'si', outcome: 'installed' }]);
    render(<Harness toast={noop} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入「损坏角色」' });
    const repair = within(dialog).getByRole('switch', { name: '修复已安装角色包：损坏角色' });
    expect(repair.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(dialog).getByRole('button', { name: '导入' }));
    expect(requests(calls)).toEqual([{ step: 'inspect', folder: false }]);
    fireEvent.click(repair);
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
    expect(requests(calls).at(-1)).toEqual({ step: 'start', task: 't1', items: [{ index: 0, replace: true }] });
  });

  it('asks about a batch, then lists each failure with its reason', async () => {
    const calls = answer(CANDIDATES, [
      { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'failed', reason: 'invalid_package', detail: 'body.bin' },
      { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'failed', reason: '角色包校验未通过' },
      { index: 4, source: '/picked/dahlia', name: '已装', id: 'dahlia', outcome: 'skipped', reason: 'same' },
    ]);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} folder />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入 6 个文件' });
    expect(requests(calls)).toEqual([{ step: 'inspect', folder: true }]);
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: /^导入 \d+ 个$/ })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 0、跳过 4、失败 2；新角色：角色包内容损坏或格式不对，重新导入这个角色包；较新：角色包校验未通过', { severity: 'danger', persistent: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens one picker for two presses of a key that shows no wait, and another once the picker is back', async () => {
    const inspect = vi.spyOn(bridge.character, 'import').mockImplementation((() => new Promise(() => {})) as never);
    render(<Harness toast={noop} onInstalled={noop} folder />);
    const start = screen.getByRole('button', { name: '开始' });
    await act(async () => void fireEvent.click(start));
    await act(async () => void fireEvent.click(start));
    expect(inspect).toHaveBeenCalledTimes(1);
    act(() => void window.dispatchEvent(new Event('focus')));
    await act(async () => void fireEvent.click(start));
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('says when nothing chosen can be imported, and opens no window', async () => {
    answer([], []);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('导入未完成：没有找到能导入的文件', { severity: 'danger', persistent: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('names each import the new package could not take in the result', async () => {
    answer(CANDIDATES.slice(1, 2), [{ index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed', notCarriedOver: ['雨衣', '跳舞'], chainEditsNotCarriedOver: 2 }]);
    render(<Harness toast={noop} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入「较新」' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
    const made = await screen.findByRole('dialog', { name: '「较新」已导入' });
    expect(made.textContent).toContain('「雨衣」没能带过来');
    expect(made.textContent).toContain('「跳舞」没能带过来');
    expect(made.textContent).toContain('有 2 条动作编排的修改没能带过来，可在「角色 › 动作编排」里重新调整');
  });

  it.each([2, 0, undefined])('counts the motion chain edits the new packages could not take in the summary, only when there are some (%s)', async (chains) => {
    answer(CANDIDATES.slice(0, 2), [
      { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'installed' },
      { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed', ...(chains === undefined ? {} : { chainEditsNotCarriedOver: chains }) },
    ]);
    const toast = vi.fn();
    render(<Harness toast={toast} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入 2 个文件' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入 2 个' })));
    if (chains) await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 2、跳过 0、失败 0；有 2 条动作编排的修改没能带到新版本，可在「角色 › 动作编排」里重新调整', { severity: 'warning', persistent: true }));
    else await waitFor(() => expect(toast).toHaveBeenCalledWith('成功 2、跳过 0、失败 0'));
  });

  it.each([false, true])('says she is on the desktop, with 显示角色, only once the import leaves her the current one (%s)', async (current) => {
    answer(CANDIDATES.slice(0, 1), [{ index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'installed' }]);
    const roster = await bridge.character.list();
    vi.spyOn(bridge.character, 'list').mockResolvedValue([...roster.map((c) => ({ ...c, active: !current && c.active })), { ...roster[0]!, id: 'aurora', name: '新角色', active: current }]);
    const show = vi.spyOn(bridge.avatar, 'setVisible');
    render(<Harness toast={noop} onInstalled={noop} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入「新角色」' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
    const made = await screen.findByRole('dialog', { name: '「新角色」已导入' });
    expect(made.textContent?.includes('角色现在在桌面上')).toBe(current);
    expect(within(made).queryByRole('button', { name: '显示角色' }) !== null).toBe(current);
    if (!current) return;
    fireEvent.click(within(made).getByRole('button', { name: '显示角色' }));
    expect(show).toHaveBeenCalledWith(true);
  });

  it.each([
    [true, null, false],
    [false, 'missing_anthropic_api_key', true],
    // Still probing: a model may be connected.
    [false, 'runtime_probe_pending', false],
  ])('names connecting a model as the next step, with the key to the AI engine, only while no model answers (chat ready %s, %s)', async (ready, error, next) => {
    answer(CANDIDATES.slice(0, 1), [{ index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'installed' }]);
    const roster = await bridge.character.list();
    vi.spyOn(bridge.character, 'list').mockResolvedValue([...roster.map((c) => ({ ...c, active: false })), { ...roster[0]!, id: 'aurora', name: '新角色', active: true }]);
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: string, path: string, ...rest: unknown[]) => {
      const r = await (request as (...a: unknown[]) => Promise<{ body: { routes: { chat: object } } }>)(method, path, ...rest);
      if (method !== 'GET' || path !== '/character/runtime') return r;
      return { ...r, body: { ...r.body, ready, routes: { ...r.body.routes, chat: { ...r.body.routes.chat, ready, error } } } };
    }) as never);
    const leave = vi.fn((go: () => void) => go());
    render(<Harness toast={noop} onInstalled={noop} leave={leave} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: '导入「新角色」' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
    const made = await screen.findByRole('dialog', { name: '「新角色」已导入' });
    expect(made.textContent?.includes('下一步：接入模型，角色才能回答')).toBe(next);
    const key = within(made).queryByRole('button', { name: '打开 AI 引擎设置' });
    expect(key !== null).toBe(next);
    // The 380 px window's foot fits two keys side by side.
    expect(within(made.querySelector('[data-part="foot"]') as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['关闭', '显示角色']);
    if (!next) return;
    fireEvent.click(key!);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toContain('/settings?group=kernel');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([false, true])('refreshes the roster after an unconfirmed sync with a confirmed install %s', async (mixed) => {
    const uncertain = { index: 0, source: '/picked/aurora', name: '新角色', id: 'aurora', outcome: 'failed', reason: 'catalog_sync_unconfirmed' };
    const confirmed = { index: 1, source: '/picked/si', name: '较新', id: 'si', outcome: 'installed' };
    answer(mixed ? CANDIDATES.slice(0, 2) : CANDIDATES.slice(0, 1), mixed ? [uncertain, confirmed] : [uncertain]);
    const toast = vi.fn();
    const changed = vi.fn();
    render(<Harness toast={toast} onInstalled={changed} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '开始' })));
    const dialog = await screen.findByRole('dialog', { name: mixed ? '导入 2 个文件' : '导入「新角色」' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: mixed ? '导入 2 个' : '导入' })));
    await waitFor(() => expect(changed).toHaveBeenCalledWith(mixed ? ['si'] : []));
    expect(toast).toHaveBeenCalledWith(
      `成功 ${mixed ? 1 : 0}、跳过 0、失败 0、同步待确认 1；新角色：角色库已更新，但没能确认写入磁盘。重启应用后若这次变更不见了，请再导入或删除一次`,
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

  it('keeps 导入… and 导入文件夹… off during a switch or an import and says why, and on while she is not running', () => {
    const onImport = vi.fn();
    const healthy = ROSTER.filter((c) => !c.damaged);
    const { rerender } = render(<Manage {...props} roster={healthy} pending="si" onImport={onImport} />);
    const keys = () => ['导入…', '导入文件夹…'].map((name) => manage().getByRole('button', { name }));
    for (const k of keys()) {
      expect([k.getAttribute('aria-disabled'), document.getElementById(k.getAttribute('aria-describedby') ?? '')?.textContent]).toEqual(['true', '正在切换']);
      fireEvent.click(k);
    }
    expect(onImport).not.toHaveBeenCalled();
    rerender(<Manage {...props} roster={healthy} importing onImport={onImport} />);
    expect(keys().map((k) => [k.getAttribute('aria-disabled'), document.getElementById(k.getAttribute('aria-describedby') ?? '')?.textContent])).toEqual([['true', '导入中'], ['true', '导入中']]);
    rerender(<Manage {...props} roster={healthy} offline onImport={onImport} />);
    expect(keys().map((k) => k.getAttribute('aria-disabled'))).toEqual([null, null]);
    fireEvent.click(keys()[1]!);
    expect(onImport).toHaveBeenCalledWith(true);
  });

  it('多选 draws the motion table\'s bar and tick boxes: the shared PickBar and PickBox', () => {
    render(<Manage {...props} onRemove={noop} />);
    fireEvent.click(manage().getByRole('button', { name: '多选' }));
    const bar = manage().getByRole('toolbar', { name: '多选' });
    expect(bar.getAttribute('data-stub')).toBe('PickBar');
    expect(within(bar).getByRole('status').textContent).toBe('已选 0/4');
    fireEvent.click(manage().getByRole('checkbox', { name: '佩丽卡' }));
    expect(within(bar).getByRole('status').textContent).toBe('已选 1/4 │ 释放 276 MB');
    const ticks = manage().getAllByRole('listitem').map((row) => row.querySelector('[data-stub="PickBox"]')?.hasAttribute('data-picked'));
    expect(ticks).toEqual([false, true, false, false]);
  });

  it('多选\'s bar keeps its height when the list overflows: it does not shrink in the 角色管理 column', () => {
    const css = ([['pages/character/Manage.module.css', manageStyles],['ui/game/PickBar.module.css', pickStyles]] as const)
      .map(([file, names]) =>
        readFileSync(join(process.cwd(), 'src', file), 'utf8').replace(/\.([a-z]\w*)\b/gi, (m, n: string) => (names[n] ? `.${names[n]}` : m)),
      )
      .join('\n');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    try {
      render(<Manage {...props} onRemove={noop} />);
      fireEvent.click(manage().getByRole('button', { name: '多选' }));
      const column = screen.getByRole('region', { name: '角色管理' });
      const item = [...column.children].find((el) => el.contains(manage().getByRole('toolbar', { name: '多选' })))!;
      expect(getComputedStyle(item).flexShrink).toBe('0');
    } finally {
      sheet.remove();
    }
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
  it('imports a folder from 角色管理, through the page to the inspection', async () => {
    const inspect = vi.spyOn(bridge.character, 'import');
    window.location.hash = '#/character?still=1';
    const pane = await openManage();
    const folder = pane.getByRole('button', { name: '导入文件夹…' });
    await act(async () => void fireEvent.click(folder));
    expect(inspect).toHaveBeenCalledWith({ step: 'inspect', folder: true }, undefined);
    const dialog = await screen.findByRole('dialog', { name: '导入 5 个文件' });
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(5);
  });

  it('marks 导入… busy at once while the picker opens, and opens no second picker on a second press', async () => {
    let end: (r: unknown) => void = () => {};
    const inspect = vi.spyOn(bridge.character, 'import').mockImplementation((() => new Promise((r) => (end = r))) as never);
    const pane = await openManage();
    const key = pane.getByRole('button', { name: '导入…' });
    await act(async () => void fireEvent.click(key));
    expect(key.getAttribute('aria-busy')).toBe('true');
    await act(async () => void fireEvent.click(key));
    expect(inspect).toHaveBeenCalledTimes(1);
    await act(async () => end({ ok: false, reason: 'cancelled' }));
    expect(key.getAttribute('aria-busy')).toBeNull();
    await act(async () => void fireEvent.click(key));
    expect(inspect).toHaveBeenCalledTimes(2);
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
    expect(await screen.findByText('角色库已更新，但没能确认写入磁盘。重启应用后若这次变更不见了，请再导入或删除一次')).toBeTruthy();
    expect(list.mock.calls.length).toBeGreaterThan(reads);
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
    await act(async () => void fireEvent.click(pane.getByRole('button', { name: '导入…' })));
    const dialog = await screen.findByRole('dialog', { name: `导入「${cur.name}」` });
    const before = actions.mock.calls.length;
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
    await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(before));
  });

  it('only the latest of two inspections shows, with its own 覆盖 choices', async () => {
    const first: PackageCandidate[] = [{ index: 0, ...src('si'), id: 'si', name: '较新', incomingVersion: '1.2.2', installedVersion: '1.2.1', relation: 'newer', ...none }];
    const second: PackageCandidate[] = [{ index: 0, ...src('voice_a'), id: 'voice_a', name: '较旧', incomingVersion: '1.0.0', installedVersion: '1.1.0', relation: 'older', ...none }];
    const answers: Array<(r: unknown) => void> = [];
    vi.spyOn(bridge.character, 'import').mockImplementation((() => new Promise((r) => answers.push(r))) as never);
    render(<Harness toast={noop} onInstalled={noop} />);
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
