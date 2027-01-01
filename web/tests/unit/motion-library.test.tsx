import { type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ImportedMotionEntry } from '../../src/bridge/protocol';
import { MotionTable, type MotionGroup } from '../../src/pages/character/MotionTable';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { toast as pushToast } from '../../src/shell/toast';
import { mountPage } from './mountPage';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;

function install() {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
}

async function mount(search = '', component: RouteComponent = CharacterPage) {
  setNavRouter(mountPage(component, `/?still=1${search}`).router);
  await waitFor(() => expect(document.querySelector('[data-page]')).not.toBeNull());
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const ID = 'bvh_walk';
const BVH: ImportedMotionEntry = { id: ID, clip: `imported_${ID}`, title: '示例舞蹈', format: 'bvh', durationS: 3, hasBgm: false, warnings: [] };
const rowOf = () => document.querySelector<HTMLElement>(`[data-motion="${ID}"]`);
const GROUPS: MotionGroup[] = [{ key: 'idle', name: '待机', rows: [{ a: { id: ID, label: BVH.title, enabled: true, section: 'idle', durationS: 3 }, no: 1 }] }];

/** The character's imported motions as the native library keeps them. */
function bvhLibrary() {
  let lib: ImportedMotionEntry[] = [];
  const real = bridge.avatar.actions.bind(bridge.avatar);
  vi.spyOn(bridge.character, 'import').mockImplementation((async (r: { step: string }) => {
    if (r.step === 'inspect') return { ok: true, task: 't1', files: [{ index: 0, file: 'walk.bvh', kind: 'motion', also: [], model: null, error: null }], packages: [] };
    lib = [{ ...BVH }];
    return { ok: true, actions: [{ id: ID, title: BVH.title, durationS: BVH.durationS, hasBgm: false, format: 'bvh', warnings: [] }], failed: [] };
  }) as never);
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
  const lib = (character: string, remove = vi.fn()) => ({ character, byId: { [ID]: BVH }, rename: () => {}, remove, busy: false, list: { status: 'success' as const, data: [] }, refresh: () => {} });
  const importBvh = async () => {
    await mount('&pane=motion');
    await click(await screen.findByRole('button', { name: '导入' }));
    expect(bridge.character.import).toHaveBeenLastCalledWith({ step: 'inspect', folder: false }, undefined);
    await click(within(await screen.findByRole('dialog', { name: '导入「walk.bvh」' })).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(rowOf()).not.toBeNull());
  };

  it('picks an imported row to rename, then deletes it only once the page asked', async () => {
    const rename = bvhLibrary();
    await importBvh();
    await click(screen.getByRole('button', { name: '多选' }));
    // Her own motions cannot be picked.
    expect(within(document.querySelector<HTMLElement>('[data-motion="nod"]')!).queryByRole('button')).toBeNull();
    await click(within(rowOf()!).getByRole('button', { name: /示例舞蹈/ }));
    await click(screen.getByRole('button', { name: '重命名' }));
    const input = within(screen.getByRole('dialog', { name: '重命名' })).getByRole('textbox');
    fireEvent.change(input, { target: { value: '慢舞' } });
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }));
    expect(rename).toHaveBeenCalledWith('si', ID, '慢舞');
    await waitFor(() => expect(rowOf()?.textContent).toContain('慢舞'));

    const ask = async (answer: string) => {
      await click(screen.getByRole('button', { name: '删除所选' }));
      await click(within(screen.getByRole('dialog', { name: '删除 1 个动作？' })).getByRole('button', { name: answer }));
    };
    await ask('取消');
    expect(bridge.character.removeMotion).not.toHaveBeenCalled();
    await ask('删除');
    await waitFor(() => expect(rowOf()).toBeNull());
    expect(bridge.character.removeMotion).toHaveBeenCalledExactlyOnceWith('si', ID, false);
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
    expect(remove).toHaveBeenCalledWith('si', ID, false);
  });

  it('draws a row far down the list once it nears the view, and empties it when it is gone', async () => {
    let seen: IntersectionObserverCallback = () => {};
    vi.stubGlobal('IntersectionObserver', class { constructor(cb: IntersectionObserverCallback) { seen = cb; } observe() {} unobserve() {} disconnect() {} });
    vi.resetModules();
    const { MotionTable: Table } = await import('../../src/pages/character/MotionTable');
    const groups: MotionGroup[] = [{ key: 'idle', name: '待机', rows: Array.from({ length: 60 }, (_, i) => ({ a: { id: `m${i}`, label: `动作 ${i}`, enabled: true }, no: i })) }];
    render(<Table figures={{}} groups={groups} sel="" onSel={() => {}} onImport={() => {}} library={{ ...lib('si'), byId: {} }} onRemove={() => {}} value={(a) => a.enabled} onToggle={() => {}} offline={false} lock={false} />);
    const last = document.querySelector('[data-motion="m59"]')!;
    const report = (isIntersecting: boolean) => act(async () => seen([{ target: last, isIntersecting, boundingClientRect: { height: 38 } } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
    expect(within(last as HTMLElement).queryByRole('switch')).toBeNull();
    await report(true);
    expect(within(last as HTMLElement).queryByRole('switch')).not.toBeNull();
    const box = within(last as HTMLElement).getByRole('switch');
    act(() => box.focus());
    await report(false);
    expect(document.activeElement).toBe(box);
    act(() => box.blur());
    await report(false);
    expect(within(last as HTMLElement).queryByRole('switch')).toBeNull();
    // A jump: the scroll event comes in the frame that first shows the row, the observer's word only after it.
    last.getBoundingClientRect = () => ({ top: 100, bottom: 138, height: 38 }) as DOMRect;
    act(() => void last.parentElement!.dispatchEvent(new Event('scroll')));
    expect(within(last as HTMLElement).queryByRole('switch')).not.toBeNull();
    expect(within(document.querySelector<HTMLElement>('[data-motion="m40"]')!).queryByRole('switch')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('says again on its row what an import left out, and nothing on a clean one', () => {
    const show = (warnings: string[]) => <MotionTable figures={{}} groups={GROUPS} sel="" onSel={() => {}} onImport={() => {}} library={{ ...lib('si'), byId: { [ID]: { ...BVH, warnings } } }} onRemove={() => {}} value={(a) => a.enabled} onToggle={() => {}} offline={false} lock={false} />;
    const { rerender } = render(show(['scale_ignored', 'translation_ignored: Neck1', 'fingers_rest']));
    expect(within(rowOf()!).getByRole('img', { name: /导入提示/ }).getAttribute('title')).toBe('动作中骨骼的缩放或位移未应用\n动作不含手指动作，手指保持自然姿势');
    rerender(show([]));
    expect(within(rowOf()!).queryByRole('img', { name: /导入提示/ })).toBeNull();
  });

  it('shows the row a link names, past an old search and once it is in the table', () => {
    const shown: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { shown.push((this as HTMLElement).dataset.motion!); });
    const two = [{ ...GROUPS[0]!, rows: [...GROUPS[0]!.rows, { a: { id: 'wave', label: '挥手', enabled: true, section: 'idle', durationS: 2 }, no: 2 }] }];
    const table = (groups: MotionGroup[], reveal?: string) => <MotionTable groups={groups} figures={{}} library={lib('si')} sel="" reveal={reveal} onSel={() => {}} offline={false} lock={false} onImport={() => {}} onRemove={() => {}} value={() => true} onToggle={() => {}} />;
    const { rerender } = render(table(two));
    fireEvent.change(screen.getByRole('textbox', { name: '搜索动作' }), { target: { value: '挥手' } });
    expect(rowOf()).toBeNull();
    rerender(table(two, ID));
    expect([rowOf() !== null, shown]).toEqual([true, [ID]]);
    rerender(table([{ ...two[0]!, rows: two[0]!.rows.slice(0, 1) }], 'wave'));
    expect(shown).toEqual([ID]);
    rerender(table(two, 'wave'));
    expect(shown).toEqual([ID, 'wave']);
  });

  it('drops an open rename and the picks when the character changes, so neither acts on the new one', async () => {
    const onRemove = vi.fn();
    const table = (character: string) => <MotionTable figures={{}} groups={GROUPS} sel="" onSel={() => {}} onImport={() => {}} library={lib(character)} onRemove={onRemove} value={(a) => a.enabled} onToggle={() => {}} offline={false} lock={false} />;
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
    const groups: MotionGroup[] = [{ key: 'idle', name: '待机', rows: [GROUPS[0]!.rows[0]!, { a: { id: RUN.id, label: RUN.title, enabled: true, section: 'idle', durationS: 3 }, no: 2 }] }];
    render(<MotionTable figures={{}} groups={groups} sel="" onSel={() => {}} onImport={() => {}} library={{ ...lib('si'), byId: { [ID]: BVH, [RUN.id]: RUN } }} onRemove={onRemove} value={(a) => a.enabled} onToggle={() => {}} offline={false} lock={false} />);
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索动作' }), { target: { value: '跑步' } }));
    expect(Array.from(document.querySelectorAll('[data-motion]')).map((r) => r.getAttribute('data-motion'))).toEqual([RUN.id]);
    await click(screen.getByRole('button', { name: '多选' }));
    await click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByRole('toolbar', { name: '多选' }).textContent).toContain('已选1个');
    await click(screen.getByRole('button', { name: '删除所选' }));
    expect(onRemove).toHaveBeenCalledWith([RUN.id]);
  });
});
