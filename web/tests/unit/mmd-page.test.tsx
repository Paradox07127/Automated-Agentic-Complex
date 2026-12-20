// MMD page: the MMD library every character shares (mmd.list/detail/import/syncState/onSync) beside its own live preview stage,
// the timeline of the selected dance under the stage, her setlist under that, the inspector under the library.
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionProgress, PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AvatarAction, AgenticComplexBridge, MmdEntry, MmdSyncState, MotionPlaylist } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Library } from '../../src/pages/mmd/Library';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { setNavRouter } from '../../src/shell/nav';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { createAppRouter } from '../../src/shell/router';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';
import { useSetlist } from '../../src/pages/mmd/useSetlist';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

let bridge: AgenticComplexBridge;

const RECT = { x: 400, y: 80, width: 360, height: 640, top: 80, left: 400, right: 760, bottom: 720, toJSON: () => ({}) } as DOMRect;
const EMPTY = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
const MMD_ACTION: AvatarAction = { id: 'mmd_a', label: '舞蹈甲', enabled: true, section: 'idle', durationS: 12, playable: true };
const entry = (id: string, title: string, state: 'baked' | 'pending' | 'failed', reason: string | null = null): MmdEntry => ({
  id, title, durationS: 12.5, hasBgm: true, hasCamera: id === 'mmd_a', hasFace: false, project: null, role: null, createdAt: '2026-11-17T10:00:00+00:00',
  characters: [{ id: 'si', state, reason }, { id: 'voice_a', state: 'pending', reason: null }],
});
const THREE = { ok: true as const, entries: [entry('mmd_a', '舞蹈甲', 'baked'), entry('mmd_b', '舞蹈乙', 'pending'), entry('mmd_c', '舞蹈丙', 'failed', 'missing_bones')] };

function install(over: Partial<Parameters<typeof createFakeBridge>[0]> = {}) {
  bridge = createFakeBridge({ surface: 'main', still: true, ...over });
  window.agenticComplex = bridge;
}

const SHELL: MmdShell = { pending: null, onPick: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };

/** The MMD page; `ready: false` does not wait for the library panel. */
async function mount(search = '', ready = true) {
  const root = createRootRoute({ component: () => <MmdPage shell={SHELL} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  if (ready) await screen.findByRole('region', { name: '舞蹈库' });
  else await waitFor(() => expect(document.querySelector('[data-page="mmd"]')).not.toBeNull());
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const item = (id: string) => document.querySelector<HTMLElement>(`[data-mmd="${id}"]`);
const rowKey = (id: string) => item(id)!.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
const pick = (id: string) => click(rowKey(id));
const press = (el: Element, key: string, opts: Partial<KeyboardEventInit> = {}) => act(async () => void fireEvent.keyDown(el, { key, ...opts }));
const inspector = () => screen.getByRole('region', { name: '当前舞蹈' });
const ops = () => screen.getByRole('group', { name: '舞蹈操作' });
const timeline = () => screen.getByRole('region', { name: '时间线' });
/** The play bar under the timeline: 桌面播放 and 舞蹈播放. */
const deck = () => screen.getByRole('group', { name: '桌面演出' });
const fact = (at: string) => inspector().querySelector<HTMLElement>(`[data-fact="${at}"]`);
const importKey = () => screen.getByRole('button', { name: /^导入(中…| MMD…)$/ }) as HTMLButtonElement;
// The fake import takes a second.
const SLOW = { timeout: 3000 };
// The app router loads the character page lazily: a cold load on a CI runner takes several seconds.
const LAZY_ROUTE = { timeout: 15000 };
/** The fake's project scanned and its first body imported as 示例舞蹈 (`mmd_dance_1`), with its camera and music. */
async function importOne() {
  const r = await bridge.mmd.scan({ folder: false });
  if (!r.ok) throw new Error(r.reason);
  await bridge.mmd.importScan({ token: r.token, items: [{ body: 0, title: '示例舞蹈' }], face: null, camera: 0, audio: 0, bgmStartS: null, project: '示例' });
}
/** Every report the page listens for, pushed at once. */
function desktop() {
  const listeners = new Set<(p: ActionProgress | null) => void>();
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
    listeners.add(cb);
    return () => void listeners.delete(cb);
  });
  return (p: ActionProgress | null) => act(async () => listeners.forEach((l) => l(p)));
}
type StagePosition = Parameters<Parameters<AgenticComplexBridge['avatar']['preview']['onPosition']>[0]>[0];
/** Every stage position the page listens for, pushed at once. */
function previewAt() {
  const listeners = new Set<(p: StagePosition) => void>();
  vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => {
    listeners.add(cb);
    return () => void listeners.delete(cb);
  });
  return (p: StagePosition) => act(async () => listeners.forEach((l) => l(p)));
}
const BAR = { x: 100, y: 0, width: 200, height: 40, top: 0, left: 100, right: 300, bottom: 40, toJSON: () => ({}) } as DOMRect;

beforeEach(() => install());
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  window.location.hash = '';
});

describe('MMD page', () => {
  it('is a pane of 角色: ?pane=mmd draws the MMD pane with its library beside the rail', async () => {
    stubMatchMedia();
    window.location.hash = '#/character?pane=mmd&still=1';
    const router = createAppRouter();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('region', { name: '舞蹈库' }, LAZY_ROUTE)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/character');
    expect(screen.getByRole('navigation', { name: '角色分区' })).toBeTruthy();
  }, 20000);

  it('calls the empty library 舞蹈库 and leads to its import: 导入 MMD… in its middle says on hover which files it takes', async () => {
    await mount();
    const empty = screen.getByText('舞蹈库尚无内容').closest('[data-stub="Empty"]')!;
    expect(empty.contains(importKey())).toBe(true);
    expect(importKey().title).toMatch(/VMD.*ZIP.*WAV.*PMX/);
  });

  it('has one primary key on the screen: 导入 MMD… while the library is empty, 桌面播放 once a dance can play', async () => {
    await mount();
    // The hidden 视频动捕 tab stays mounted; its keys are not on the screen.
    const primaries = () => [...document.querySelectorAll('[data-page="mmd"] [data-variant="primary"]')].filter((b) => !b.closest('[hidden]')).map((b) => b.textContent);
    await waitFor(() => expect(primaries()).toEqual(['导入 MMD…']));
    cleanup();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    expect(primaries()).toEqual(['桌面播放']);
    expect(importKey().getAttribute('data-variant')).toBe('ghost');
  });

  it('says beside 桌面播放 that the character only dances while the dance plays', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(within(deck()).getByRole('button', { name: '桌面播放' })).toBeTruthy());
    expect(deck().querySelector('[data-stub="InfoTip"] [role="tooltip"]')!.textContent).toMatch(/^跳舞期间将暂停视线跟随、转头、点击互动/);
  });

  it('names the list after the character and draws no play bar before a dance is picked', async () => {
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue([{ ...MMD_ACTION }]);
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    const band = await screen.findByRole('region', { name: '演出列表' });
    expect(band.querySelector('h3')!.textContent).toBe('祀的演出列表');
    cleanup();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [] });
    await mount();
    await screen.findByText('舞蹈库尚无内容');
    expect(screen.queryByRole('group', { name: '桌面演出' })).toBeNull();
  });

  it('`board=1`: the desktop plays her list from its first dance, framed in the list, and its key reads 停止', async () => {
    window.location.hash = '#/character?pane=mmd&board=1';
    install();
    await mount();
    const band = await screen.findByRole('region', { name: '演出列表' });
    await waitFor(() => expect(band.querySelectorAll('[data-playlist-row]')).toHaveLength(3));
    await waitFor(() => expect(band.querySelector('[data-playlist-row="mmd_dance_1"]')!.getAttribute('aria-current')).toBe('true'));
    expect([...band.querySelectorAll('[data-playlist-row][aria-current]')].map((r) => r.getAttribute('data-playlist-row'))).toEqual(['mmd_dance_1']);
    expect(within(band).getByRole('button', { name: '停止' })).toBeTruthy();
    expect(within(band).queryByRole('button', { name: '连播' })).toBeNull();
  });

  it('ends the heads row in 导入角色包…, which opens the character package import', async () => {
    const check = vi.spyOn(bridge.character, 'importPackage');
    await mount();
    const heads = await screen.findByRole('group', { name: '角色头像' });
    const add = await within(heads).findByRole('button', { name: '导入角色包…' });
    expect(within(heads).getAllByRole('button').at(-1)).toBe(add);
    await click(add);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('selects the dance a link names (?sel=)', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount('&sel=mmd_b');
    await waitFor(() => expect(item('mmd_b')).not.toBeNull());
    expect(rowKey('mmd_b').getAttribute('aria-pressed')).toBe('true');
    expect(inspector().getAttribute('data-mmd-detail')).toBe('mmd_b');
  });
});

describe('MMD inspector and timeline', () => {
  it('says in one line what the selected dance holds: the music offset, the mapped faces, the blinks, the camera cuts and their field of view', async () => {
    await importOne();
    await mount();
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull());
    await pick('mmd_dance_1');
    await waitFor(() => expect(fact('face')).not.toBeNull());
    expect([...inspector().querySelectorAll('[data-fact]')].map((f) => f.textContent)).toEqual(['偏移 0.00 s', '3 种表情已映射', '沿用舞蹈眨眼', '27 次切镜', '视场角 12–40°']);
    expect(within(ops()).getAllByRole('button').map((b) => b.textContent)).toEqual(['更换音频', '重命名', '删除…']);
  });

  it('shows only the actions while no character has the dance baked', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [entry('mmd_b', '舞蹈乙', 'pending')] });
    const read = vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: false, reason: 'not_baked' });
    await mount();
    await waitFor(() => expect(read).toHaveBeenCalledWith('mmd_b'));
    await act(async () => {});
    expect(inspector().querySelectorAll('[data-fact]')).toHaveLength(0);
    expect(within(ops()).getByRole('button', { name: '重命名' })).toBeTruthy();
    expect(within(inspector()).queryByRole('alert')).toBeNull();
  });

  it('says a failed read of the dance’s details with its reason and 重试, and reads it again', async () => {
    await importOne();
    const read = vi.spyOn(bridge.mmd, 'detail').mockResolvedValueOnce({ ok: false, reason: 'internal', detail: '动作工具已退出' });
    await mount();
    await waitFor(() => expect(within(inspector()).getByRole('alert').textContent).toContain('读取舞蹈详情失败：动作工具已退出'));
    await click(within(inspector()).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(inspector()).queryByRole('alert')).toBeNull());
    expect(fact('face')).not.toBeNull();
  });

  it('follows the desktop while it plays the selected dance: DESKTOP, its clock and playhead, and its pause', async () => {
    const push = desktop();
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    await importOne();
    await mount();
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull());
    expect(timeline().getAttribute('data-source')).toBe('preview');
    expect(document.querySelector('[data-preview-stage]')!.textContent).toContain('页内预览');
    expect(within(timeline()).getByRole('slider', { name: '播放进度' }).getAttribute('aria-disabled')).toBe('true');
    await push({ id: 'mmd_dance_1', tS: 84, durationS: 223.33, paused: false });
    expect(timeline().getAttribute('data-source')).toBe('desktop');
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('1:24 / 3:43');
    expect(within(timeline()).getByRole('slider', { name: '播放进度' }).getAttribute('aria-valuenow')).toBe('84');
    expect(document.querySelector('[data-preview-stage]')!.textContent).toContain('正在桌面端播放');
    expect(within(deck()).getByRole('button', { name: '停止桌面播放' })).toBeTruthy();
    await press(within(timeline()).getByRole('slider', { name: '播放进度' }), ' ');
    expect(control).toHaveBeenCalledWith('pause');
    await press(within(timeline()).getByRole('slider', { name: '播放进度' }), 'ArrowRight');
    expect(control).toHaveBeenLastCalledWith('seek', 89);
    await push({ id: 'mmd_other', tS: 1, durationS: 9, paused: false });
    expect(timeline().getAttribute('data-source')).toBe('preview');
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:00 / 3:43');
  });

  it('follows the stage preview of the selected dance: PREVIEW, its clock and playhead, space pauses it, a drag and ← → seek it', async () => {
    const push = previewAt();
    const control = vi.spyOn(bridge.avatar.preview, 'control').mockResolvedValue();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'transportBar' in this.dataset ? BAR : EMPTY;
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    expect(within(timeline()).getByRole('slider', { name: '播放进度' }).getAttribute('aria-disabled')).toBe('true');
    await push({ t: 7, duration: 30, playing: false, action: 'mmd_b' });
    expect(within(timeline()).getByLabelText('时钟').textContent).not.toContain('0:07');
    await push({ t: 4.2, duration: 12.4, playing: false, action: 'mmd_a' });
    expect(timeline().getAttribute('data-source')).toBe('preview');
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:04 / 0:12');
    const slider = within(timeline()).getByRole('slider', { name: '播放进度' });
    expect(slider.getAttribute('aria-valuenow')).toBe('4.2');
    await press(slider, ' ');
    expect(control).toHaveBeenLastCalledWith({ op: 'resume' });
    await push({ t: 4.2, duration: 12.4, playing: true, action: 'mmd_a' });
    await press(slider, ' ');
    expect(control).toHaveBeenLastCalledWith({ op: 'pause' });
    await press(slider, 'ArrowRight');
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 9.2 });
    await press(slider, 'ArrowLeft');
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 0 });
    await act(async () => {
      fireEvent.pointerDown(slider, { clientX: 200, pointerId: 1, button: 0 });
      fireEvent.pointerUp(slider, { clientX: 200, pointerId: 1, button: 0 });
    });
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 6.2 });
    await push(null);
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:00 / 0:12');
    expect(slider.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('MMD library', () => {
  it('imports a project: its 确认单, the result line, then the entry baked for her with its part and marks, played on the desktop', async () => {
    const imp = vi.spyOn(bridge.mmd, 'importScan');
    const play = vi.spyOn(bridge.avatar, 'playAction');
    await mount();
    await click(await screen.findByRole('button', { name: '导入 MMD…' }));
    await click(within(await screen.findByRole('dialog', { name: '导入 MMD' }, SLOW)).getByRole('button', { name: '导入' }));
    expect(imp).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '导入中…' }).getAttribute('aria-disabled')).toBe('true');
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull(), SLOW);
    expect(document.querySelector('[data-motion-import]')?.textContent).toBe('已导入「サンプルダンス · SampleDancerA」');
    const row = item('mmd_dance_1')!;
    expect(row.textContent).toContain('サンプルダンス · SampleDancerA');
    expect(row.textContent).toContain('3:43');
    expect([...row.querySelectorAll('[data-stub="DarkRow"] i')].map((i) => i.textContent).filter(Boolean)).toEqual(['镜头', '音乐', '口型']);
    await pick('mmd_dance_1');
    await click(within(deck()).getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenCalledWith('mmd_dance_1', 1);
  });

  it('shows her state of each entry: baked plays, pending waits, failed says why in its row', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(item('mmd_c')).not.toBeNull());
    expect(within(item('mmd_a')!).getByText('镜头')).toBeTruthy();
    expect(item('mmd_a')!.getAttribute('data-state')).toBe('baked');
    expect(within(deck()).getByRole('button', { name: '桌面播放' })).toBeTruthy();
    expect(item('mmd_b')!.getAttribute('data-state')).toBe('pending');
    expect(item('mmd_b')!.textContent).toContain('待同步');
    await pick('mmd_b');
    expect(inspector().getAttribute('data-mmd-detail')).toBe('mmd_b');
    expect(within(deck()).queryByRole('button', { name: '桌面播放' })).toBeNull();
    expect(within(ops()).getByRole('button', { name: '重命名' })).toBeTruthy();
    expect(item('mmd_c')!.textContent).toContain('当前角色骨骼与该 MMD 动作不兼容');
    await pick('mmd_c');
    expect(within(deck()).queryByRole('button', { name: '桌面播放' })).toBeNull();
  });

  it('filters the rows by the 全部 / 可播放 chips and by the search, and draws no chips when every dance stands the same', async () => {
    const list = vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(item('mmd_c')).not.toBeNull());
    const chips = screen.getByRole('group', { name: '筛选' });
    const chip = (name: RegExp) => within(chips).getByRole('button', { name });
    expect(within(chips).getAllByRole('button').map((t) => t.textContent)).toEqual(['全部', '可播放']);
    expect(chip(/全部/).getAttribute('aria-pressed')).toBe('true');
    await click(chip(/可播放/));
    expect(chip(/可播放/).getAttribute('aria-pressed')).toBe('true');
    expect(chip(/全部/).getAttribute('aria-pressed')).toBe('false');
    expect([item('mmd_a'), item('mmd_b'), item('mmd_c')].map((e) => e != null)).toEqual([true, false, false]);
    await click(chip(/全部/));
    fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '乙' } });
    await waitFor(() => expect([item('mmd_a'), item('mmd_b'), item('mmd_c')].map((e) => e != null)).toEqual([false, true, false]));
    expect(inspector().getAttribute('data-mmd-detail')).toBe('mmd_b');
    cleanup();
    list.mockResolvedValue({ ok: true, entries: [entry('mmd_a', '舞蹈甲', 'baked')] });
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    expect(screen.queryByRole('group', { name: '筛选' })).toBeNull();
  });

  it('shows the sync while it runs and reads the lists again when it ends', async () => {
    let push: (s: MmdSyncState) => void = () => {};
    vi.spyOn(bridge.mmd, 'onSync').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    const list = vi.spyOn(bridge.mmd, 'list');
    const actions = vi.spyOn(bridge.avatar, 'actions');
    await mount();
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByRole('status', { name: '舞蹈库同步' })).toBeNull();
    await act(async () => push({ running: true, character: 'si', total: 3, done: 1, failed: 0, stage: null, fraction: 1 / 3 }));
    const strip = screen.getByRole('status', { name: '舞蹈库同步' });
    const bar = within(strip).getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('33');
    expect(strip.textContent).toBe('正在同步舞蹈库至 祀准备中1/3正在载入33%');
    await act(async () => push({ running: true, character: 'si', total: 3, done: 2, failed: 0, stage: 'write', fraction: 0.7 }));
    expect(strip.textContent).toContain('写入角色包2/3');
    expect(within(strip).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('70');
    const lists = list.mock.calls.length;
    const reads = actions.mock.calls.length;
    await act(async () => push({ running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 }));
    expect(screen.queryByRole('status', { name: '舞蹈库同步' })).toBeNull();
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(lists));
    await waitFor(() => expect(actions.mock.calls.length).toBeGreaterThan(reads));
  });

  it('says one thing at a time on the strip: a running import over the sync, and the import result folds away on the next pick', async () => {
    let sync: (s: MmdSyncState) => void = () => {};
    vi.spyOn(bridge.mmd, 'onSync').mockImplementation((cb) => {
      sync = cb;
      return () => {};
    });
    await mount();
    await act(async () => sync({ running: true, character: 'si', total: 3, done: 1, failed: 0, stage: 'write', fraction: 0.3 }));
    await click(screen.getByRole('button', { name: '导入 MMD…' }));
    await click(within(await screen.findByRole('dialog', { name: '导入 MMD' })).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(screen.getByRole('status', { name: 'MMD 导入' }).textContent).toContain('正在导入「サンプルダンス · SampleDancerA」'));
    expect(screen.queryByRole('status', { name: '舞蹈库同步' })).toBeNull();
    await act(async () => sync({ running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 }));
    await waitFor(() => expect(document.querySelector('[data-motion-import]')).not.toBeNull(), SLOW);
    expect(screen.queryByRole('status', { name: 'MMD 导入' })).toBeNull();
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull());
    await pick('mmd_dance_1');
    expect(document.querySelector('[data-motion-import]')).toBeNull();
  });

  it('renames and deletes the selected entry; the delete says every character loses it', async () => {
    const rename = vi.spyOn(bridge.character, 'renameMotion');
    const remove = vi.spyOn(bridge.character, 'removeMotion');
    await importOne();
    await mount();
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull());
    await pick('mmd_dance_1');
    await click(within(ops()).getByRole('button', { name: '重命名' }));
    const input = within(screen.getByRole('dialog', { name: '重命名' })).getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('示例舞蹈');
    fireEvent.change(input, { target: { value: '慢舞' } });
    await act(async () => void fireEvent.keyDown(input, { key: 'Enter' }));
    expect(rename).toHaveBeenCalledWith('si', 'mmd_dance_1', '慢舞');
    await waitFor(() => expect(item('mmd_dance_1')?.textContent).toContain('慢舞'));
    await click(within(ops()).getByRole('button', { name: '删除…' }));
    const dialog = screen.getByRole('dialog', { name: '删除动作' });
    expect(dialog.textContent).toContain('所有角色');
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mmd_dance_1');
    await waitFor(() => expect(item('mmd_dance_1')).toBeNull());
  });

  it('更换音频 keeps the dance selected under its id and reads its detail again for the new music; a press on the scrim keeps what was entered', async () => {
    const setMedia = vi.spyOn(bridge.mmd, 'setMedia');
    const read = vi.spyOn(bridge.mmd, 'detail');
    await importOne();
    await mount();
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull());
    await pick('mmd_dance_1');
    await waitFor(() => expect(fact('bgm')).not.toBeNull());
    const reads = read.mock.calls.length;
    await click(within(ops()).getByRole('button', { name: '更换音频' }));
    const offset = within(screen.getByRole('dialog', { name: '更换音频' })).getByRole('textbox', { name: '音乐偏移' });
    await act(async () => void fireEvent.change(offset, { target: { value: '1.5' } }));
    await act(async () => void fireEvent.mouseDown(screen.getByRole('dialog', { name: '更换音频' }).parentElement!));
    expect((within(screen.getByRole('dialog', { name: '更换音频' })).getByRole('textbox', { name: '音乐偏移' }) as HTMLInputElement).value).toBe('1.5');
    await click(within(screen.getByRole('dialog', { name: '更换音频' })).getByRole('button', { name: '选择音频' }));
    expect(setMedia).toHaveBeenCalledWith('mmd_dance_1', { bgm: 'pick', bgmStartS: 1.5 });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads), SLOW);
    expect(read.mock.calls.at(-1)).toEqual(['mmd_dance_1']);
    expect(rowKey('mmd_dance_1').getAttribute('aria-pressed')).toBe('true');
    expect(inspector().getAttribute('data-mmd-detail')).toBe('mmd_dance_1');
  });

  it('moves the selection with ↑ ↓, adds with Enter, renames with F2 and asks to delete with Delete', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue([{ ...MMD_ACTION }]);
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockResolvedValue({ ok: true });
    await mount();
    await waitFor(() => expect(within(item('mmd_a')!).queryByRole('button', { name: '加入演出列表' })).not.toBeNull());
    await press(rowKey('mmd_a'), 'ArrowDown');
    expect(rowKey('mmd_b').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(rowKey('mmd_b'));
    await press(rowKey('mmd_b'), 'ArrowUp');
    expect(rowKey('mmd_a').getAttribute('aria-pressed')).toBe('true');
    await press(rowKey('mmd_a'), 'Enter');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a'], loop: 'off', speed: 1 });
    await press(rowKey('mmd_a'), 'F2');
    expect(screen.getByRole('dialog', { name: '重命名' })).toBeTruthy();
    await click(within(screen.getByRole('dialog', { name: '重命名' })).getByRole('button', { name: '取消' }));
    await press(rowKey('mmd_a'), 'Delete');
    expect(screen.getByRole('dialog', { name: '删除动作' })).toBeTruthy();
  });

  it('draws her 演出列表 under the timeline with only the dances in it; a row’s ＋ adds one and shows its place', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const real = bridge.avatar.actions.bind(bridge.avatar);
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [...(await real()), { ...MMD_ACTION }]);
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockResolvedValue({ ok: true });
    await mount();
    const band = await screen.findByRole('region', { name: '演出列表' });
    expect(screen.getByRole('region', { name: '舞蹈库' }).contains(band)).toBe(false);
    expect(timeline().compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(band.textContent).toContain('列表为空');
    expect(band.querySelector('[data-playlist-row]')).toBeNull();
    // Not baked for her: not hers, so no ＋.
    expect(within(item('mmd_b')!).queryByRole('button', { name: '加入演出列表' })).toBeNull();
    await click(within(item('mmd_a')!).getByRole('button', { name: '加入演出列表' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a'], loop: 'off', speed: 1 });
    expect(band.querySelector('[data-playlist-row="mmd_a"]')?.textContent).toContain('舞蹈甲');
    expect(band.textContent).toContain('1 项 │ 共 12.5 s');
    expect(within(item('mmd_a')!).queryByRole('button', { name: '加入演出列表' })).toBeNull();
    // The length, then her list's place on the yellow square.
    expect([...item('mmd_a')!.querySelectorAll('.num')].map((n) => n.textContent)).toEqual(['0:13', '1']);
  });
});

describe('MMD stage preview', () => {
  function stage() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewStage' in this.dataset ? RECT : EMPTY;
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    return vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (_at: PreviewPlacement) => true);
  }

  it('previews the selected baked dance as the stage in the stage’s rect, looped with 循环', async () => {
    const show = stage();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ x: 400, y: 80, w: 360, h: 640, action: 'mmd_a', stage: true })));
    expect(show.mock.lastCall?.[0]).not.toHaveProperty('loop');
    await click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' }));
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a', loop: true, stage: true })));
  });

  it('saves 舞蹈播放 (全屏居中 / 原地, in that order), where the desktop plays a dance, beside 桌面播放', async () => {
    stage();
    const save = vi.spyOn(bridge.settings, 'save');
    await mount();
    const seg = await screen.findByRole('radiogroup', { name: '舞蹈播放' });
    expect(within(seg).getAllByRole('radio').map((r) => r.textContent)).toEqual(['全屏居中', '原地']);
    expect(within(seg).getByRole('radio', { name: '全屏居中' }).getAttribute('aria-checked')).toBe('true');
    await click(within(seg).getByRole('radio', { name: '原地' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ 'rnd.track': 'off' }));
    await waitFor(() => expect(within(seg).getByRole('radio', { name: '原地' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('does not preview a dance that is not baked for her', async () => {
    const show = stage();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await pick('mmd_b');
    await waitFor(() => expect(show.mock.lastCall?.[0]).not.toHaveProperty('action'));
    expect(show.mock.lastCall?.[0]).not.toHaveProperty('stage');
    await pick('mmd_c');
    await act(async () => {});
    expect(show.mock.lastCall?.[0]).not.toHaveProperty('action');
    expect(screen.queryByRole('radiogroup', { name: '播放方式' })).toBeNull();
  });

  it('stops the preview while the desktop plays the selected dance', async () => {
    const push = desktop();
    const show = stage();
    const hide = vi.spyOn(bridge.avatar.preview, 'hide');
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await push({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false });
    await waitFor(() => expect(hide).toHaveBeenCalled());
  });

  it('puts no control inside the stage while she is drawn there', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    const st = document.querySelector('[data-preview-stage]')!;
    expect(st.querySelectorAll(':is(button, [role="radio"], input, a):not([hidden])').length).toBe(0);
  });

  it('previews for the character on the desktop: after a switch to one without the dance, her idle', async () => {
    const show = stage();
    let push: (s: Awaited<ReturnType<AgenticComplexBridge['app']['runtime']>>) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    const rt = await bridge.app.runtime();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await act(async () => push({ ...rt, character: { ...rt.character, current: 'voice_a', shown: 'voice_a', agentd: 'voice_a' } }));
    await waitFor(() => expect(show.mock.lastCall?.[0]).not.toHaveProperty('action'));
  });

  it('frames her in the stage’s place in the preview layer, left of the panel, and the whole layer again on leaving', async () => {
    const LAYER = { x: 0, y: 0, width: 1000, height: 800, top: 0, left: 0, right: 1000, bottom: 800, toJSON: () => ({}) } as DOMRect;
    const LEFT = { ...LAYER, width: 600, right: 600 } as DOMRect;
    const layer = document.body.appendChild(document.createElement('div'));
    layer.dataset.previewLayer = '';
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewLayer' in this.dataset ? LAYER : 'previewStage' in this.dataset ? LEFT : EMPTY;
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const view = vi.spyOn(bridge.avatar.preview, 'view');
    try {
      await mount();
      await waitFor(() => expect(view).toHaveBeenLastCalledWith({ turn: 0, zoom: 1, frame: [0, 0, 0.6, 1] }));
      cleanup();
      expect(view).toHaveBeenLastCalledWith({ turn: 0, zoom: 1, frame: [0, 0, 1, 1] });
    } finally {
      layer.remove();
    }
  });
});

describe('MMD page · whose it is', () => {
  const B_ACTION: AvatarAction = { ...MMD_ACTION, id: 'mmd_b', label: '舞蹈乙' };

  it('follows a switch the shell pushes: her name, her actions and her dances of the one list, which a change writes whole', async () => {
    let who = 'si';
    let push: (s: Awaited<ReturnType<AgenticComplexBridge['app']['runtime']>>) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => (who === 'si' ? [{ ...MMD_ACTION }] : [{ ...B_ACTION }]));
    vi.spyOn(bridge.character, 'getPlaylist').mockImplementation(async () => ({ items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 }));
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockResolvedValue({ ok: true });
    const rt = await bridge.app.runtime();
    await mount();
    const list = await screen.findByRole('region', { name: '演出列表' });
    expect(list.textContent).toContain('祀');
    await waitFor(() => expect(list.querySelector('[data-playlist-row="mmd_a"]')).not.toBeNull());
    expect(list.querySelector('[data-playlist-row="mmd_b"]')).toBeNull();
    await bridge.character.switchTo('voice_a');
    who = 'voice_a';
    await act(async () => push({ ...rt, character: { ...rt.character, current: 'voice_a', shown: 'voice_a', agentd: 'voice_a' } }));
    await waitFor(() => expect(screen.getByRole('region', { name: '演出列表' }).textContent).toContain('佩丽卡'));
    const after = screen.getByRole('region', { name: '演出列表' });
    await waitFor(() => expect(after.querySelector('[data-playlist-row="mmd_b"]')).not.toBeNull());
    expect(after.querySelector('[data-playlist-row="mmd_a"]')).toBeNull();
    await click(within(within(after).getByRole('radiogroup', { name: '连播速度' })).getByRole('radio', { name: '2×' }));
    expect(set).toHaveBeenLastCalledWith('voice_a', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 2 });
  });

  it('waits for the roster before it says how a dance stands for her, and offers no import meanwhile', async () => {
    vi.spyOn(bridge.character, 'list').mockReturnValue(new Promise(() => {}));
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await act(async () => {});
    expect(item('mmd_a')).toBeNull();
    expect(importKey().getAttribute('aria-disabled')).toBe('true');
  });

  it('says the roster read failed in the page’s bar and reads it again on 重试', async () => {
    const roster = vi.spyOn(bridge.character, 'list').mockRejectedValue({ code: 'failed' });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount('', false);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('读取角色列表失败'));
    expect(item('mmd_a')).toBeNull();
    expect(screen.queryByRole('region', { name: '舞蹈库' })).toBeNull();
    const n = roster.mock.calls.length;
    await click(screen.getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(roster.mock.calls.length).toBeGreaterThan(n));
  });

  it('offers no import without a character', async () => {
    vi.spyOn(bridge.character, 'list').mockResolvedValue([]);
    await mount();
    await waitFor(() => expect(within(screen.getByRole('region', { name: '舞蹈库' })).queryByText('当前无可用角色', { selector: 'p' })).not.toBeNull());
    expect(screen.queryByRole('button', { name: /^导入(中…| MMD…)$/ })).toBeNull();
    expect(screen.queryByRole('region', { name: '演出列表' })).toBeNull();
  });
});

describe('MMD page · 失败与未接入', () => {
  it('says the bridge’s failure of a retry, not the reason of the read before it', () => {
    render(<Library data={{ ok: false, reason: 'bad_zip', detail: '' }} error="not_implemented" onRetry={() => {}} current="si" sel={undefined} onPick={() => {}} />);
    expect(screen.getByRole('alert').textContent).toContain('读取舞蹈库失败：当前版本暂不支持');
  });

  it('offers no dance and no import without an avatar, and does not read the library', async () => {
    install({ capabilities: { avatar: false } });
    const list = vi.spyOn(bridge.mmd, 'list');
    await mount();
    expect(screen.queryByRole('button', { name: /^导入(中…| MMD…)$/ })).toBeNull();
    expect(within(screen.getByRole('region', { name: '舞蹈库' })).getByText('未接入角色渲染进程', { selector: 'p' })).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
  });

  it('drops the selected dance’s inspector when a later library read fails', async () => {
    const list = vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const qc = createQueryClient();
    const root = createRootRoute({ component: () => <MmdPage shell={SHELL} /> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(within(ops()).getByRole('button', { name: '重命名' })).toBeTruthy());
    list.mockRejectedValue({ code: 'failed' });
    await act(async () => void (await qc.refetchQueries({ queryKey: ['mmd', 'list'] })));
    await waitFor(() => expect(within(screen.getByRole('region', { name: '舞蹈库' })).getByRole('alert')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '重命名' })).toBeNull();
    expect(screen.queryByRole('region', { name: '时间线' })).toBeNull();
  });
});

describe('MMD page · 播放方式', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewStage' in this.dataset ? RECT : EMPTY;
    });
  });

  it('loops the stage even when the desktop avatar cannot loop', async () => {
    install({ capabilities: { actionLoop: false } });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (_at: PreviewPlacement) => true);
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    expect(screen.queryByRole('radiogroup', { name: '播放方式' })).toBeNull();
    await click(within(screen.getByRole('radiogroup', { name: '舞台播放方式' })).getByRole('radio', { name: '循环' }));
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a', loop: true })));
  });

  it('loops 桌面播放 too with 循环, and 停止桌面播放 ends it', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const play = vi.spyOn(bridge.avatar, 'playAction');
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    await click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' }));
    await click(within(deck()).getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenCalledWith('mmd_a', 1, { loop: true });
    await click(await within(deck()).findByRole('button', { name: '停止桌面播放' }));
    expect(stop).toHaveBeenCalled();
    expect(await within(deck()).findByRole('button', { name: '桌面播放' })).toBeTruthy();
  });
});

describe('MMD page · detail and playhead', () => {
  it('reads the selected dance’s detail again for the character a switch brings', async () => {
    let push: (s: Awaited<ReturnType<AgenticComplexBridge['app']['runtime']>>) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const read = vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: false, reason: 'not_baked' });
    const rt = await bridge.app.runtime();
    await mount();
    await waitFor(() => expect(read).toHaveBeenCalledWith('mmd_a'));
    const reads = read.mock.calls.length;
    await bridge.character.switchTo('voice_a');
    await act(async () => push({ ...rt, character: { ...rt.character, current: 'voice_a', shown: 'voice_a', agentd: 'voice_a' } }));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
  });

  it('does not read the detail again when the window regains focus', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    const read = vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: false, reason: 'not_baked' });
    await mount();
    await waitFor(() => expect(read).toHaveBeenCalledWith('mmd_a'));
    await act(async () => {});
    const reads = read.mock.calls.length;
    try {
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await act(async () => {});
      expect(read.mock.calls.length).toBe(reads);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it('drops the stage position of the dance before when another is picked', async () => {
    const push = previewAt();
    const other = { ...entry('mmd_d', '舞蹈丁', 'baked'), durationS: 30 };
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [entry('mmd_a', '舞蹈甲', 'baked'), other] });
    await mount();
    await waitFor(() => expect(item('mmd_d')).not.toBeNull());
    await push({ t: 4.2, duration: 12.4, playing: true, action: 'mmd_a' });
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:04 / 0:12');
    await pick('mmd_d');
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:00 / 0:30');
    // The old load still reports until the new one starts; it is not the new dance's position.
    await push({ t: 4.4, duration: 12.4, playing: true, action: 'mmd_a' });
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:00 / 0:30');
  });

  it('draws the body and music lanes on the same time axis as the playhead', async () => {
    const push = desktop();
    await importOne();
    await mount();
    await waitFor(() => expect(timeline().querySelector('[data-lane="bgm"] svg')).not.toBeNull());
    const r = await bridge.mmd.list();
    const long = r.ok ? r.entries.find((e) => e.id === 'mmd_dance_1')!.durationS * 2 : 0;
    await push({ id: 'mmd_dance_1', tS: 1, durationS: long, paused: false });
    expect(timeline().querySelector<HTMLElement>('[data-lane="body"] i')!.style.width).toBe('50%');
    expect(timeline().querySelector<SVGElement>('[data-lane="bgm"] svg')!.style.width).toBe('50%');
  });
});

describe('MMD page · 视频动捕', () => {
  afterEach(() => pluginsReset());

  it('keeps a capture that ends while 舞蹈库 is shown: back on 视频动捕 its clip is there', async () => {
    pluginsOn('motion_capture');
    const up = { mode: 'url' as const, url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' };
    vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: up, tts_api: up, tts_openai: up, tts_breeze: up, motion: up, mocap: up, llm: up });
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-a', displayName: 'a.mp4' });
    let done: (r: Awaited<ReturnType<AgenticComplexBridge['mocap']['captureVideo']>>) => void = () => {};
    vi.spyOn(bridge.mocap, 'captureVideo').mockImplementation(() => new Promise((r) => (done = r)));
    await mount('&view=mocap', false);
    const tab = (name: string) => screen.getByRole('tab', { name });
    await click(within(await screen.findByRole('radiogroup', { name: '视频来源' })).getByRole('radio', { name: '本地视频' }));
    await click(screen.getByRole('button', { name: '选择视频…' }));
    await screen.findByText('a.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));
    await click(tab('舞蹈库'));
    await act(async () => done({ ok: true, id: 'mc-1', seconds: 2, frames: 60, engine: 'instant', hasHands: true, hasFace: false, faceFrames: 0, quality: {}, timingMs: {} }));
    await click(tab('视频动捕'));
    expect(await screen.findByRole('group', { name: '提取的动作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /开始提取/ })).toBeNull();
  });
});

describe('MMD desk playback and setlist races', () => {
  type Runtime = Awaited<ReturnType<AgenticComplexBridge['app']['runtime']>>;

  const baked = (id: string, title: string): MmdEntry => ({
    id, title, durationS: 10, hasBgm: false, hasCamera: false, hasFace: false, project: null, role: null, createdAt: '',
    characters: ['si', 'voice_a'].map((c) => ({ id: c, state: 'baked' as const, reason: null })),
  });
  const ACTIONS: AvatarAction[] = [
    { id: 'mmd_a', label: '舞蹈甲', enabled: true, section: 'idle', durationS: 10, playable: true },
    { id: 'mmd_b', label: '舞蹈乙', enabled: true, section: 'idle', durationS: 10, playable: true },
  ];

  beforeEach(() => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [baked('mmd_a', '舞蹈甲'), baked('mmd_b', '舞蹈乙')] });
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue(ACTIONS);
  });

  /** The MMD page; `runtime` sends a new runtime snapshot (her process, the switch, the current character). */
  async function mount() {
    let send: (s: Runtime) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => {
      send = cb;
      return () => {};
    });
    const rt = await bridge.app.runtime();
    const root = createRootRoute({ component: () => <MmdPage shell={SHELL} /> });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('region', { name: '舞蹈库' });
    return {
      runtime: (over: { avatar?: Runtime['processes']['avatar']['state']; switching?: boolean; current?: string } = {}) =>
        act(async () =>
          send({
            ...rt,
            character: { ...rt.character, switching: over.switching ?? false, ...(over.current ? { current: over.current, shown: over.current, agentd: over.current } : {}) },
            processes: { ...rt.processes, avatar: { ...rt.processes.avatar, state: over.avatar ?? 'running' } },
          }),
        ),
    };
  }

  const desk = (name: '桌面播放' | '停止桌面播放') => within(deck()).queryByRole('button', { name }) as HTMLButtonElement | null;

  /** Loops mmd_a on the desktop, as 循环 then 桌面播放 do. */
  async function loopA() {
    await waitFor(() => expect(document.querySelector('[data-mmd="mmd_a"]')).not.toBeNull());
    await click(within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' }));
    await click(desk('桌面播放')!);
    await waitFor(() => expect(desk('停止桌面播放')).not.toBeNull());
  }

  describe('MMD · 停止桌面播放 belongs to the loop it stops', () => {
    it('drops 停止桌面播放 when the avatar goes offline, and does not bring it back when she runs again', async () => {
      const m = await mount();
      await loopA();
      await m.runtime({ avatar: 'stopped' });
      expect(desk('停止桌面播放')).toBeNull();
      expect(desk('桌面播放')!.getAttribute('aria-disabled')).toBe('true');
      await m.runtime();
      expect(desk('停止桌面播放')).toBeNull();
    });

    it('drops 停止桌面播放 after a switch to another character', async () => {
      const m = await mount();
      await loopA();
      await m.runtime({ current: 'voice_a' });
      await waitFor(() => expect(screen.getByRole('region', { name: '当前舞蹈' }).getAttribute('data-mmd-detail')).toBe('mmd_a'));
      expect(desk('停止桌面播放')).toBeNull();
      expect(desk('桌面播放')).not.toBeNull();
    });

    it('offers 桌面播放 on another dance while one loops', async () => {
      await mount();
      await loopA();
      await click(document.querySelector('[data-mmd="mmd_b"] button[aria-pressed]')!);
      expect(screen.getByRole('region', { name: '当前舞蹈' }).getAttribute('data-mmd-detail')).toBe('mmd_b');
      expect(desk('停止桌面播放')).toBeNull();
      expect(desk('桌面播放')).not.toBeNull();
    });

    it('greys 停止桌面播放 with the same reason as 桌面播放 while she switches, and 导入 MMD with it', async () => {
      const m = await mount();
      await loopA();
      await m.runtime({ switching: true });
      expect(desk('停止桌面播放')!.getAttribute('aria-disabled')).toBe('true');
      expect(desk('停止桌面播放')!.title).toBe('角色切换中');
      expect(screen.getByRole('button', { name: '导入 MMD…' }).getAttribute('aria-disabled')).toBe('true');
    });
  });

  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((r, j) => {
      resolve = r;
      reject = j;
    });
    return { promise, resolve, reject };
  }

  describe('MMD · her list', () => {
    const IDS = ['mmd_a', 'mmd_b'];
    const speed2 = (list: HTMLElement) => within(within(list).getByRole('radiogroup', { name: '连播速度' })).getByRole('radio', { name: '2×' }) as HTMLButtonElement;
    const addB = () => within(item('mmd_b')!).getByRole('button', { name: '加入演出列表' });

    it('greys her list’s edits with the reason while it is read, greys a row’s + with it on hover, and does not call it empty', async () => {
      vi.spyOn(bridge.character, 'getPlaylist').mockReturnValue(new Promise(() => {}));
      const set = vi.spyOn(bridge.character, 'setPlaylist');
      await mount();
      const list = await screen.findByRole('region', { name: '演出列表' });
      expect(speed2(list).disabled).toBe(true);
      expect(speed2(list).title).toBe('正在读取演出列表');
      await waitFor(() => expect(item('mmd_b')).not.toBeNull());
      expect(addB().getAttribute('aria-disabled')).toBe('true');
      expect(addB().title).toBe('正在读取演出列表');
      await click(addB());
      expect(set).not.toHaveBeenCalled();
      expect(list.textContent).not.toContain('列表为空');
    });

    it('says a failed read of her list with 重试 instead of an empty list, and keeps its edits off until it is read', async () => {
      const read = vi.spyOn(bridge.character, 'getPlaylist').mockRejectedValueOnce({ code: 'failed' }).mockResolvedValue({ items: ['mmd_a'], loop: 'off', speed: 1 });
      const set = vi.spyOn(bridge.character, 'setPlaylist').mockResolvedValue({ ok: true });
      await mount();
      const list = await screen.findByRole('region', { name: '演出列表' });
      await waitFor(() => expect(within(list).getByRole('alert').textContent).toContain('读取演出列表失败：角色渲染进程无响应'));
      expect(list.textContent).not.toContain('列表为空');
      expect(speed2(list).disabled).toBe(true);
      expect(speed2(list).title).toBe('演出列表未能读取，请先重试');
      await click(speed2(list));
      expect(set).not.toHaveBeenCalled();
      await click(within(list).getByRole('button', { name: /重试/ }));
      await waitFor(() => expect(list.querySelector('[data-playlist-row="mmd_a"]')).not.toBeNull());
      expect(read).toHaveBeenCalledTimes(2);
      expect(within(list).queryByRole('alert')).toBeNull();
      expect(speed2(list).disabled).toBe(false);
    });

    it('stops checking the desktop in other tabs and hidden windows, then ignores an old reply', async () => {
      vi.useFakeTimers();
      const late = deferred<Awaited<ReturnType<AgenticComplexBridge['avatar']['playlistState']>>>();
      const read = vi.spyOn(bridge.avatar, 'playlistState').mockReturnValueOnce(late.promise)
        .mockResolvedValue({ playing: true, index: 0, id: 'mmd_a' });
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      try {
        const { result, rerender, unmount } = renderHook((active) => useSetlist('si', IDS, vi.fn(), active), { initialProps: true });
        rerender(false);
        await act(async () => vi.advanceTimersByTimeAsync(3100));
        expect(read).toHaveBeenCalledTimes(1);
        visibility.mockReturnValue('hidden');
        rerender(true);
        await act(async () => vi.advanceTimersByTimeAsync(3100));
        expect(read).toHaveBeenCalledTimes(1);
        visibility.mockReturnValue('visible');
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
        expect(read).toHaveBeenCalledTimes(2);
        await act(async () => late.resolve({ playing: false, index: null, id: null }));
        expect(result.current.now.playing).toBe(true);
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await act(async () => vi.advanceTimersByTimeAsync(3100));
        expect(read).toHaveBeenCalledTimes(2);
        unmount();
      } finally {
        visibility.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not show a failed playback read as stopped and can recover', async () => {
      vi.spyOn(bridge.avatar, 'playlistState').mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ playing: true, index: 0, id: 'mmd_a' });
      const { result } = renderHook(() => useSetlist('si', IDS, vi.fn(), true));
      await waitFor(() => expect(result.current.readError).toContain('角色渲染进程无响应'));
      expect(result.current.off).not.toBeNull();
      await act(async () => result.current.retry());
      expect(result.current.readError).toBeNull();
      expect(result.current.now.playing).toBe(true);
    });

    it('is not saved before it is read', async () => {
      const read = deferred<MotionPlaylist>();
      vi.spyOn(bridge.character, 'getPlaylist').mockReturnValue(read.promise);
      const set = vi.spyOn(bridge.character, 'setPlaylist');
      vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: false, index: null, id: null });
      const { result } = renderHook(() => useSetlist('si', IDS, vi.fn(), true));
      act(() => result.current.put(['mmd_b']));
      expect(set).not.toHaveBeenCalled();
      await act(async () => read.resolve({ items: ['mmd_a'], loop: 'off', speed: 1 }));
      expect(result.current.items).toEqual(['mmd_a']);
      act(() => result.current.put(['mmd_a', 'mmd_b']));
      expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    });

    it('keeps a newer edit when an older save fails after it', async () => {
      vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: [], loop: 'off', speed: 1 });
      vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: false, index: null, id: null });
      const first = deferred<{ ok: true }>();
      vi.spyOn(bridge.character, 'setPlaylist').mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
      const toast = vi.fn();
      const { result } = renderHook(() => useSetlist('si', IDS, toast, true));
      await act(async () => {});
      act(() => result.current.put(['mmd_a']));
      await act(async () => result.current.put(['mmd_a', 'mmd_b']));
      await act(async () => first.reject({ code: 'failed' }));
      expect(result.current.items).toEqual(['mmd_a', 'mmd_b']);
      expect(toast).toHaveBeenCalledWith('保存演出列表失败：角色渲染进程无响应', { severity: 'danger' });
    });
  });
});

describe('MMD page · what stays on screen', () => {
  afterEach(() => pluginsReset());

  it('drops the timeline and 桌面播放 of the library read before once 舞蹈 is turned off', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await waitFor(() => expect(within(deck()).getByRole('button', { name: '桌面播放' })).toBeTruthy());
    expect(timeline()).toBeTruthy();
    await act(async () => setPlugins({ [pluginKey('dance')]: false }));
    expect(screen.queryByRole('button', { name: '桌面播放' })).toBeNull();
    expect(screen.queryByRole('region', { name: '时间线' })).toBeNull();
    expect(screen.queryByRole('group', { name: '桌面演出' })).toBeNull();
  });

  it('keeps 舞蹈播放 on screen while a search matches no dance', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    await mount();
    await screen.findByRole('radiogroup', { name: '舞蹈播放' });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '没有这支舞' } });
    await waitFor(() => expect(item('mmd_a')).toBeNull());
    expect(screen.getByRole('radiogroup', { name: '舞蹈播放' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '桌面播放' })).toBeNull();
    expect(screen.queryByRole('region', { name: '时间线' })).toBeNull();
  });

  it('shows no 页内预览 mark on a stage whose preview failed', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewStage' in this.dataset ? RECT : EMPTY;
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(false);
    await mount();
    const stageEl = document.querySelector<HTMLElement>('[data-preview-stage]')!;
    await waitFor(() => expect(within(stageEl).getByRole('button', { name: '重试预览' })).toBeTruthy());
    expect(within(stageEl).queryByText('页内预览')).toBeNull();
  });
});
