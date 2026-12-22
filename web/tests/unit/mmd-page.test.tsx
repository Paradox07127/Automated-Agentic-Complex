// MMD page: the MMD library every character shares (mmd.list/detail/import/syncState/onSync) beside its own live preview stage,
// the timeline of the selected dance under the stage, her setlist under that, the inspector under the library.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionProgress, PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AvatarAction, AgenticComplexBridge, MmdDetail, MmdEntry, MotionPlaylist } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { setNavRouter } from '../../src/shell/nav';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { useSetlist, type Setlist as SetlistState } from '../../src/pages/mmd/useSetlist';
import { Inspector } from '../../src/pages/mmd/Inspector';
import { Setlist } from '../../src/pages/mmd/Setlist';
import i18n from '../../src/i18n';
import { isDisabled } from './dom';
import type { MmdSyncState } from '../../../protocol/ui-bridge/motion.mts';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));
/** Each draw of the library: the page draws it whenever the page itself draws. */
const libraryDraws = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../src/pages/mmd/Library', async (original) => {
  const real = await original<typeof import('../../src/pages/mmd/Library')>();
  return { ...real, Library: (p: Parameters<typeof real.Library>[0]) => ((libraryDraws.n += 1), real.Library(p)) };
});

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

const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };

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
const inspector = () => screen.getByRole('region', { name: '当前舞蹈' });
const ops = () => screen.getByRole('group', { name: '舞蹈操作' });
const timeline = () => screen.getByRole('region', { name: '时间线' });
/** The play bar under the timeline: 桌面播放 and 舞蹈播放. */
const deck = () => screen.getByRole('group', { name: '桌面演出' });
const fact = (at: string) => inspector().querySelector<HTMLElement>(`[data-fact="${at}"]`);
// The fake import takes a second.
const SLOW = { timeout: 3000 };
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

beforeEach(() => install());
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  window.location.hash = '';
});

describe('MMD inspector and timeline', () => {
  it('hands the import of the character heads on the dance page to the page around it, which has the one flow', async () => {
    await mount();
    const heads = await screen.findByRole('group', { name: '角色头像' });
    await click(await within(heads).findByRole('button', { name: '导入角色…' }));
    expect(SHELL.onImport).toHaveBeenCalledTimes(1);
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
});

describe('MMD library', () => {
  it('imports a project for the active character and plays it on the desktop', async () => {
    const play = vi.spyOn(bridge.avatar, 'playAction');
    await mount();
    await click(await waitFor(() => {
      const button = screen.getByRole('button', { name: '导入 MMD…' });
      expect(isDisabled(button)).toBe(false);
      return button;
    }, SLOW));
    await click(within(await screen.findByRole('dialog', { name: '导入 MMD' }, SLOW)).getByRole('button', { name: '导入' }));
    await waitFor(() => expect(item('mmd_dance_1')).not.toBeNull(), SLOW);
    expect(item('mmd_dance_1')!.textContent).toContain('サンプルダンス · SampleDancerA');
    await pick('mmd_dance_1');
    await click(within(deck()).getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenCalledWith('mmd_dance_1', 1);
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
});

describe('MMD stage preview', () => {
  function stage() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewStage' in this.dataset ? RECT : EMPTY;
    });
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue(THREE);
    return vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (_at: PreviewPlacement) => true);
  }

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

  it('stops the preview while the desktop plays the selected dance', async () => {
    const push = desktop();
    const show = stage();
    const hide = vi.spyOn(bridge.avatar.preview, 'hide');
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await push({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false });
    await waitFor(() => expect(hide).toHaveBeenCalled());
  });

  it('draws only the timeline for each report of the desktop’s play, and the page only when the dance it plays changes', async () => {
    const push = desktop();
    stage();
    await mount();
    await waitFor(() => expect(item('mmd_a')).not.toBeNull());
    await push({ id: 'wave', tS: 0, durationS: 3, paused: false });
    let from = libraryDraws.n;
    for (const tS of [0.25, 0.5, 0.75]) await push({ id: 'wave', tS, durationS: 3, paused: false });
    expect(libraryDraws.n - from).toBe(0);
    await push({ id: 'mmd_a', tS: 1, durationS: 12.5, paused: false });
    expect(within(deck()).getByRole('button', { name: '停止桌面播放' })).toBeTruthy();
    from = libraryDraws.n;
    await push({ id: 'mmd_a', tS: 3.6, durationS: 12.5, paused: false });
    expect(libraryDraws.n - from).toBe(0);
    expect(within(timeline()).getByLabelText('时钟').textContent).toBe('0:03 / 0:12');
    const bar = within(timeline()).getByRole('slider');
    expect(bar.getAttribute('aria-valuenow')).toBe('3');
    expect(parseFloat(bar.querySelector<HTMLElement>('i')!.style.getPropertyValue('--f'))).toBeCloseTo(3.6 / 12.5);
  });

  it('starts the paused stage preview from the timeline’s play key, as space does', async () => {
    stage();
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => {
      queueMicrotask(() => cb({ action: 'mmd_a', t: 0, duration: 12.5, playing: false }));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar.preview, 'control');
    await mount();
    // The timeline comes once her roster and the library are read, after the library's panel.
    await click(await within(await screen.findByRole('region', { name: '时间线' })).findByRole('button', { name: '继续' }));
    expect(control).toHaveBeenCalledWith({ op: 'resume' });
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
});

describe('MMD page · English counts', () => {
  afterEach(async () => {
    await act(() => i18n.changeLanguage('zh-Hans'));
  });

  it('says one dance, one expression and one camera cut in the singular, more in the plural', async () => {
    await act(() => i18n.changeLanguage('en'));
    const detail = (n: number): MmdDetail => ({
      id: 'mmd_a', source: null, face: { mapped: Array(n).fill('あ'), unmapped: [], blinkFromDance: false },
      camera: { cuts: Array(n).fill(1), fovDeg: [30, 40] }, bgm: null, lanes: { bins: 0, mouth: null, loudness: null },
    });
    const list = (n: number): SetlistState => ({
      items: Array.from({ length: n }, (_, i) => `mmd_${i}`), loop: 'off', speed: 1, now: { playing: false, index: null, id: null },
      put: vi.fn(), move: vi.fn(), setLoop: vi.fn(), setSpeed: vi.fn(), toggle: vi.fn(), off: null, readError: null, retry: vi.fn(),
    });
    const facts = (n: number) => {
      const { container, unmount } = render(
        <>
          <Inspector entry={entry('mmd_a', 'Dance A', 'baked')} detail={detail(n)} readError={null} onRetry={vi.fn()} editOff={null} onMedia={vi.fn()} onRename={vi.fn()} onRemove={vi.fn()} />
          <Setlist who="Si" cards={[{ id: 'mmd_0', title: 'Dance A', durationS: 3.2 }]} list={list(n)} blocked={null} />
        </>,
      );
      const said = [container.querySelector('[data-fact="face"]')!.textContent, container.querySelector('[data-fact="camera"]')!.textContent];
      const sum = container.querySelector('[data-playlist]')!.textContent!;
      unmount();
      return { said, sum };
    };
    const one = facts(1);
    expect(one.said).toEqual(['1 expression mapped', '1 camera cut']);
    expect(one.sum).toContain('1 item │ 3.2 s total');
    const two = facts(2);
    expect(two.said).toEqual(['2 expressions mapped', '2 camera cuts']);
    expect(two.sum).toContain('2 items │');
  });
});

describe('MMD page · 失败与未接入', () => {
  it('offers no dance and no import without an avatar, and does not read the library', async () => {
    install({ capabilities: { avatar: false } });
    const list = vi.spyOn(bridge.mmd, 'list');
    await mount();
    expect(screen.queryByRole('button', { name: /^导入(中…| MMD…)$/ })).toBeNull();
    expect(within(screen.getByRole('region', { name: '舞蹈库' })).getByText('这次启动没有加载角色画面，无法在桌面播放动作；请重新安装或更新应用', { selector: 'p' })).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
  });
});

describe('MMD page · 播放方式', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return 'previewStage' in this.dataset ? RECT : EMPTY;
    });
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
    it('greys 停止桌面播放 with the same reason as 桌面播放 while she switches, and 导入 MMD with it', async () => {
      const m = await mount();
      await loopA();
      await m.runtime({ switching: true });
      expect(desk('停止桌面播放')!.getAttribute('aria-disabled')).toBe('true');
      expect(document.getElementById(desk('停止桌面播放')!.getAttribute('aria-describedby') ?? '')?.textContent).toBe('角色切换中');
      expect(screen.getByRole('button', { name: '导入 MMD…' }).getAttribute('aria-disabled')).toBe('true');
    });

    it('gives 桌面播放 back once the desktop plays another action in place of the loop', async () => {
      const push = desktop();
      const stop = vi.spyOn(bridge.avatar, 'stopAction');
      await mount();
      await loopA();
      await push({ id: 'mmd_a', tS: 1, durationS: 10, paused: false });
      await push({ id: 'wave', tS: 0, durationS: 3, paused: false });
      expect(desk('桌面播放')).not.toBeNull();
      expect(desk('停止桌面播放')).toBeNull();
      expect(stop).not.toHaveBeenCalled();
    });
  });

  it('reads the dance’s details again once her sync bakes it: before, they were of another character’s bake', async () => {
    let push: (s: MmdSyncState) => void = () => {};
    vi.spyOn(bridge.mmd, 'onSync').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    const mine = { ...baked('mmd_a', '舞蹈甲'), characters: [{ id: 'si', state: 'pending' as const, reason: null }, { id: 'voice_a', state: 'baked' as const, reason: null }] };
    const list = vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [mine] });
    const detail = vi.spyOn(bridge.mmd, 'detail');
    await mount();
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    await act(async () => push({ running: true, character: 'si', total: 1, done: 0, failed: 0, stage: null, fraction: 0 }));
    list.mockResolvedValue({ ok: true, entries: [baked('mmd_a', '舞蹈甲')] });
    await act(async () => push({ running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 }));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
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

    it('says a failed read of her list with 重试 instead of an empty list, and keeps its edits off until it is read', async () => {
      const read = vi.spyOn(bridge.character, 'getPlaylist').mockRejectedValueOnce({ code: 'failed' }).mockResolvedValue({ items: ['mmd_a'], loop: 'off', speed: 1 });
      const set = vi.spyOn(bridge.character, 'setPlaylist').mockResolvedValue({ ok: true });
      await mount();
      const list = await screen.findByRole('region', { name: '演出列表' });
      await waitFor(() => expect(within(list).getByRole('alert').textContent).toContain('读取演出列表失败：原因未知'));
      expect(list.textContent).not.toContain('列表为空');
      expect(isDisabled(speed2(list))).toBe(true);
      expect(speed2(list).title).toBe('演出列表未能读取，请先重试');
      await click(speed2(list));
      expect(set).not.toHaveBeenCalled();
      await click(within(list).getByRole('button', { name: /重试/ }));
      await waitFor(() => expect(list.querySelector('[data-playlist-row="mmd_a"]')).not.toBeNull());
      expect(read).toHaveBeenCalledTimes(2);
      expect(within(list).queryByRole('alert')).toBeNull();
      expect(isDisabled(speed2(list))).toBe(false);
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
      expect(toast).toHaveBeenCalledWith('保存演出列表失败：原因未知，请重试；反复出现时复制诊断信息反馈', { severity: 'danger' });
    });

    it('goes back to the list on disk when two edits in a row both fail to save', async () => {
      vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
      vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: false, index: null, id: null });
      const first = deferred<{ ok: true }>();
      const second = deferred<{ ok: true }>();
      vi.spyOn(bridge.character, 'setPlaylist').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { result } = renderHook(() => useSetlist('si', IDS, vi.fn(), true));
      await act(async () => {});
      act(() => result.current.move(0, 1));
      act(() => result.current.setLoop('all'));
      await act(async () => first.reject({ code: 'failed' }));
      await act(async () => second.reject({ code: 'failed' }));
      expect(result.current.items).toEqual(['mmd_a', 'mmd_b']);
      expect(result.current.loop).toBe('off');
    });

    it('writes one edit at a time, so the shell cannot store an older one last', async () => {
      vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
      vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: false, index: null, id: null });
      const first = deferred<{ ok: true }>();
      const set = vi.spyOn(bridge.character, 'setPlaylist').mockReturnValueOnce(first.promise).mockResolvedValue({ ok: true });
      const { result } = renderHook(() => useSetlist('si', IDS, vi.fn(), true));
      await act(async () => {});
      act(() => result.current.move(0, 1));
      act(() => result.current.setLoop('all'));
      act(() => result.current.setSpeed(2));
      expect(set).toHaveBeenCalledTimes(1);
      await act(async () => first.resolve({ ok: true }));
      expect(set).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'all', speed: 2 });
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
});
