import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge';
import type { AgenticComplexBridge, MocapCaptureResult } from '../../src/bridge/protocol';
import { MocapTry } from '../../src/pages/character/MocapTry';
import { useMocapVideo } from '../../src/pages/character/mocapVideo';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';
import { setDevMode } from '../../src/shell/devMode';
import { isDisabled, whyOff } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

let bridge: AgenticComplexBridge;
const click = (el: Element) => act(async () => void fireEvent.click(el));
const shown = vi.fn();
const pane = (character = 'voice_a') => <MocapTry character={character} onShow={shown} />;
/** agentd's row of the clip gm-1. */
let row: { id: string; title: string; kept: boolean };
async function begin() {
  await screen.findByRole('radio', { name: 'Bilibili Dance' });
  await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
}

beforeEach(() => {
  pluginsOn('motion_capture');
  row = { id: 'gm-1', title: 'dance', kept: false };
  bridge = createFakeBridge({ surface: 'main', still: true, routes: [
    { method: 'GET', path: '/motions/library', handler: () => ({ status: 200, body: { motions: [{ ...row }], recent_limit: 10 } }) },
    { method: 'PUT', path: '/motions/library/:id', handler: ({ body }) => ({ status: 200, body: Object.assign(row, body) }) },
  ] });
  window.agenticComplex = bridge;
  const up: ServiceRecord = { mode: 'url', url: 'http://127.0.0.1:48840', command: [], cwd: '' };
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: up, tts_openai: up, tts_breeze: up, motion: up, mocap: up, llm: up });
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' }]);
});
afterEach(() => {
  cleanup();
  useMocapVideo.setState(useMocapVideo.getInitialState(), true);
  shown.mockReset();
  pluginsReset();
  setDevMode(true);
  delete window.agenticComplex;
  vi.restoreAllMocks();
  window.location.hash = '';
});

const extract = async () => {
  vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-1', displayName: 'dance.mp4' });
  await click(await screen.findByRole('radio', { name: '本地视频' }));
  await click(screen.getByRole('button', { name: '选择视频' }));
  await click(screen.getByRole('button', { name: /开始提取/ }));
};
const result = () => screen.findByRole('group', { name: '提取的动作' });

it('makes a clip of the picked video, plays it on the stage, and keeps it where its key leads', async () => {
  const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({ ok: true, id: 'gm-1', seconds: 2 });
  const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(true);
  render(pane(), { wrapper: WithQuery });
  await extract();
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ handle: 'h-1' }));
  const made = await result();
  expect(made.textContent).toMatch(/dance.*2\.0 秒/);
  await click(screen.getByRole('button', { name: '播放' }));
  expect(play).toHaveBeenCalledWith('gm-1');
  expect(screen.queryByRole('button', { name: /前往生成/ })).toBeNull();
  await click(screen.getByRole('button', { name: '收藏' }));
  expect(row.kept).toBe(true);
  expect(made.textContent).toContain('已收藏到「生成」页');
  await click(screen.getByRole('button', { name: /前往生成/ }));
  expect(shown).toHaveBeenCalledWith({ id: 'gm-1', prompt: 'dance' });
  await click(screen.getByRole('button', { name: '取消收藏' }));
  expect(row.kept).toBe(false);
  expect(screen.getByRole('button', { name: '收藏' })).toBeTruthy();
});

it('has the video and its clip again after the section was left, a clip made meanwhile too, and not for another character', async () => {
  let finish!: (r: MocapCaptureResult) => void;
  vi.spyOn(bridge.mocap, 'captureVideo').mockReturnValue(new Promise((r) => (finish = r)));
  const again = () => (cleanup(), render(pane(), { wrapper: WithQuery }));
  render(pane(), { wrapper: WithQuery });
  await extract();
  again();
  expect((await screen.findAllByText('正在提取动作')).length).toBeGreaterThan(0);
  for (const held of [screen.getByRole('radiogroup', { name: '视频来源' }), screen.getByRole('button', { name: '选择视频' }), screen.getByRole('switch', { name: '3D 手指' })])
    expect([isDisabled(held), whyOff(held)]).toEqual([true, '正在提取动作']);
  cleanup();
  await act(async () => finish({ ok: true, id: 'gm-1', seconds: 2 }));
  const view = again();
  expect((await result()).textContent).toContain('dance');
  expect(screen.getByText('dance.mp4')).toBeTruthy();
  view.rerender(pane('si'));
  expect(screen.queryByRole('group', { name: '提取的动作' })).toBeNull();
  // 生成 can rename, keep and delete it too.
  Object.assign(row, { title: 'spin', kept: true });
  again();
  await screen.findByRole('button', { name: '取消收藏' });
  expect((await result()).textContent).toContain('spin');
  row.id = 'gm-2';
  again();
  await screen.findByRole('button', { name: /开始提取/ });
});

it('picks the screen or window whose picture is pressed, screens first, and none while following', async () => {
  const of = (id: string, name: string, kind: 'screen' | 'window', thumbnailDataUrl = 'data:image/png;base64,AAAA') => ({ id, name, kind, thumbnailDataUrl });
  vi.mocked(bridge.mocap.listSources).mockResolvedValue([of('window:1:0', 'Dance', 'window'), of('window:2:0', 'Notes', 'window', ''), of('screen:1:0', '主屏幕', 'screen')]);
  const start = vi.spyOn(bridge.mocap, 'startLive');
  const { container } = render(pane(), { wrapper: WithQuery });
  const sources = within(await screen.findByRole('radiogroup', { name: '可共享的屏幕与窗口' }));
  const picked = () => sources.getAllByRole('radio', { checked: true }).map((e) => e.textContent);
  expect(sources.getAllByRole('radio').map((e) => e.textContent)).toEqual(['主屏幕', 'Dance', 'Notes']);
  expect(picked()).toEqual(['Dance']);
  await click(container.querySelector('img')!);
  expect(picked()).toEqual(['主屏幕']);
  fireEvent.keyDown(sources.getByRole('radio', { name: '主屏幕' }), { key: 'ArrowLeft' });
  expect(picked()).toEqual(['Notes']);
  await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'window:2:0' }));
  await click(container.querySelector('[role=radio] img')!);
  expect(picked()).toEqual(['Notes']);
  const locked = sources.getByRole('radio', { name: 'Dance' });
  fireEvent.mouseEnter(locked);
  expect(document.getElementById(locked.getAttribute('aria-describedby')!)!.textContent).toBe('实时跟跳中不可切换画面');
  for (const held of [screen.getByRole('radiogroup', { name: '视频来源' }), screen.getByRole('button', { name: '刷新画面' })])
    expect([isDisabled(held), whyOff(held)]).toEqual([true, '实时跟跳中不可切换画面']);
});

it('saves the hands and the face at once, for a follow under way and for the next clip', async () => {
  render(pane(), { wrapper: WithQuery });
  await begin();
  await click(screen.getByRole('switch', { name: '3D 手指' }));
  await click(screen.getByRole('switch', { name: '表情与眼神' }));
  cleanup();
  render(pane(), { wrapper: WithQuery });
  for (const name of ['3D 手指', '表情与眼神']) await screen.findByRole('switch', { name, checked: false });
});

it.each([[false], [true]])('shows the figures of a follow only in developer mode (%s)', async (dev) => {
  setDevMode(dev);
  render(pane(), { wrapper: WithQuery });
  await begin();
  const live = (await screen.findByRole('status', { name: '实时动捕状态' })).textContent!;
  for (const found of ['已找到人物', '桌面上的角色正在跟着动']) expect(live).toContain(found);
  for (const figure of ['FPS', 'ms', '面部控制项 18 个']) expect(live.includes(figure)).toBe(dev);
});

it('says that the legs are not in the picture', async () => {
  const push = bridge.mocap.pushFrame.bind(bridge.mocap);
  vi.spyOn(bridge.mocap, 'pushFrame').mockImplementation(async (a) => ({ ...(await push(a)), legs: false }) as never);
  render(pane(), { wrapper: WithQuery });
  await begin();
  expect((await screen.findByRole('status', { name: '实时动捕状态' })).textContent).toContain('腿没拍到');
});

/** Every way a live follow of the screen ends must close its capture. */
it.each(['停止跟跳', 'the section is left', 'another character'])('ends the screen capture: %s', async (how) => {
  const start = vi.spyOn(bridge.mocap, 'startLive');
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const view = render(pane(), { wrapper: WithQuery });
  await begin();
  await waitFor(() => expect(push).toHaveBeenCalled());
  const { streamId } = start.mock.calls[0]![0];
  expect(stop).not.toHaveBeenCalled();
  if (how === '停止跟跳') await click(screen.getByRole('button', { name: /停止跟跳/ }));
  else if (how === 'the section is left') view.unmount();
  else view.rerender(pane('si'));
  expect(stop).toHaveBeenCalledWith({ streamId });
  push.mockClear();
  await act(async () => new Promise(requestAnimationFrame));
  expect(push).not.toHaveBeenCalled();
});

it('goes on following while the main window is hidden, when the page draws no frames', async () => {
  const pushed = bridge.mocap.pushFrame.bind(bridge.mocap);
  const push = vi.spyOn(bridge.mocap, 'pushFrame').mockImplementation(async (a) => (await new Promise((r) => setTimeout(r, 5)), pushed(a)));
  render(pane(), { wrapper: WithQuery });
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  await begin();
  await screen.findByRole('button', { name: /停止跟跳/ });
  await waitFor(() => expect(push.mock.calls.length).toBeGreaterThan(2));
});

it('a capture still opening when the character changes is closed and sends no frame', async () => {
  let opened!: (r: { ok: boolean; streamId: string }) => void;
  const start = vi.spyOn(bridge.mocap, 'startLive').mockReturnValue(new Promise((r) => (opened = r)));
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const view = render(pane(), { wrapper: WithQuery });
  await begin();
  const { streamId } = start.mock.calls[0]![0];
  view.rerender(pane('si'));
  await act(async () => opened({ ok: true, streamId }));
  expect(stop).toHaveBeenCalledWith({ streamId });
  expect(push).not.toHaveBeenCalled();
});

it('discards window previews even when a refresh finishes after the plug-in is off', async () => {
  const list = [{ id: 'window:77:0', name: '私人窗口', kind: 'window' as const, thumbnailDataUrl: 'data:image/png;base64,AAAA' }];
  let finish!: (sources: typeof list) => void;
  vi.mocked(bridge.mocap.listSources).mockResolvedValueOnce(list).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  const view = render(pane(), { wrapper: WithQuery });
  await screen.findByRole('radio', { name: '私人窗口' });
  expect(view.container.querySelector('img')).not.toBeNull();
  await click(screen.getByRole('button', { name: '刷新画面' }));
  act(() => pluginsReset());
  await act(async () => finish(list));
  expect(view.container.querySelector('img')).toBeNull();
  expect(view.container.textContent).not.toContain('私人窗口');
});

it('does not offer a former window for capture after a failed refresh', async () => {
  render(pane(), { wrapper: WithQuery });
  await screen.findByRole('radio', { name: 'Bilibili Dance' });
  vi.mocked(bridge.mocap.listSources).mockRejectedValueOnce(new Error('offline'));
  await click(screen.getByRole('button', { name: '刷新画面' }));
  expect((await screen.findByRole('alert')).textContent).not.toContain('已停止');
  expect(screen.queryByRole('radio', { name: 'Bilibili Dance' })).toBeNull();
  expect(screen.getByRole('button', { name: /开始实时跟跳/ }).matches(':disabled,[aria-disabled=true]')).toBe(true);
  await click(screen.getByRole('button', { name: '刷新画面' }));
  await begin();
  await screen.findByRole('button', { name: /停止跟跳/ });
});

const start = () => screen.getByRole('button', { name: /开始实时跟跳/ });

it('without the screen recording grant names it and leads to it, before any follow and at a refused start; the local video needs none', async () => {
  vi.mocked(bridge.mocap.listSources).mockRejectedValueOnce({ code: 'permission_denied' });
  render(pane(), { wrapper: WithQuery });
  const said = '未获得屏幕录制权限：请在系统设置的隐私设置中允许本应用录制屏幕，然后重试';
  const need = () => screen.queryByRole('status', { name: '屏幕录制' });
  await waitFor(() => expect(need()?.textContent).toContain(said));
  expect([screen.queryByText('实时跟跳已停止'), isDisabled(start()), whyOff(start())]).toEqual([null, true, said]);
  await click(screen.getByRole('button', { name: '打开系统权限' }));
  expect(window.location.hash).toContain('group=privacy');
  await click(screen.getByRole('radio', { name: '本地视频' }));
  expect(need()).toBeNull();

  await click(screen.getByRole('radio', { name: '实时跟跳' }));
  vi.spyOn(bridge.mocap, 'startLive').mockResolvedValue({ ok: false, streamId: 's', reason: 'permission_denied' });
  await begin();
  await waitFor(() => expect(need()?.textContent).toContain(said));
  expect(screen.queryByText('实时跟跳已停止')).toBeNull();
});

it('names what keeps the list of screens and windows empty: there is none, she is hidden, or 免打扰 is on', async () => {
  let tell!: (s: DesktopState) => void;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((tell = cb), () => {}));
  const list = vi.mocked(bridge.mocap.listSources).mockResolvedValue([]);
  const request = vi.spyOn(bridge.agentd, 'request');
  const checks = () => request.mock.calls.filter(([, path]) => path === '/mocap/health').length;
  const say = (hidden: boolean, quiet: boolean) => act(async () => tell({ hidden, quiet } as DesktopState));
  render(pane(), { wrapper: WithQuery });
  const row = () => document.getElementById('set-mocap_screen')!.textContent;
  await waitFor(() => expect(document.getElementById('set-mocap_screen')).toBeTruthy());
  const off = (why: string) => {
    expect(row()).toContain(why);
    expect([isDisabled(start()), whyOff(start())]).toEqual([true, why]);
  };
  // A check can start the service: none while she is hidden, for a video neither.
  await click(screen.getByRole('radio', { name: '本地视频' }));
  await say(true, false);
  expect(checks()).toBe(0);
  await click(screen.getByRole('radio', { name: '实时跟跳' }));
  off('请先显示角色');
  expect([list.mock.calls.length, checks()]).toEqual([0, 0]);
  await say(false, false);
  await waitFor(() => off('未检测到可共享的屏幕或窗口，请点击「刷新画面」重试'));
  expect([list.mock.calls.length, checks()]).toEqual([1, 1]);
  list.mockResolvedValue([{ id: 'window:77:0', name: '私人窗口', kind: 'window', thumbnailDataUrl: '' }]);
  await click(screen.getByRole('button', { name: '刷新画面' }));
  await screen.findByRole('radio', { name: '私人窗口' });
  await say(false, true);
  off('请先结束免打扰');
  expect(screen.queryByRole('radio', { name: '私人窗口' })).toBeNull();
});

it.each<[string, string, (m: AgenticComplexBridge['mocap']) => unknown]>([
  ['does not open', '未能获取屏幕或窗口画面', (m) => vi.spyOn(m, 'startLive').mockResolvedValue({ ok: false, streamId: 's', reason: 'capture_unavailable' })],
  ['ends by itself', '实时跟跳已停止后台服务未运行', (m) => vi.spyOn(m, 'pushFrame').mockResolvedValue({ ok: false, streamId: 's', reason: 'offline' })],
  ['breaks off', '实时跟跳已停止后台服务未运行', (m) => vi.spyOn(m, 'pushFrame').mockRejectedValue({ code: 'offline' })],
])('a follow that %s says so, closes its capture and asks for no more frames', async (_, said, fail) => {
  fail(bridge.mocap);
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  render(pane(), { wrapper: WithQuery });
  await begin();
  expect((await screen.findByRole('alert')).textContent).toMatch(new RegExp(`^${said}`));
  expect(stop).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /开始实时跟跳/ })).toBeTruthy();
  push.mockClear();
  await act(async () => new Promise(requestAnimationFrame));
  expect(push).not.toHaveBeenCalled();
});

/** agentd's `GET /mocap/health`, with `over` in it. */
function health(over: object) {
  const real = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation((async (...args: Parameters<typeof real>) => {
    const r = await real(...args);
    return args[1] === '/mocap/health' ? { ...r, body: { ...(r.body as object), ...over } } : r;
  }) as typeof real);
}

it('says that the face model is not installed in place of an unseen face, and follows the body', async () => {
  health({ face_ready: false });
  const push = bridge.mocap.pushFrame.bind(bridge.mocap);
  vi.spyOn(bridge.mocap, 'pushFrame').mockImplementation(async (a) => ({ ...(await push(a)), detectedFace: false }) as never);
  render(pane(), { wrapper: WithQuery });
  await begin();
  const live = (await screen.findByRole('status', { name: '实时动捕状态' })).textContent!;
  expect(live).toContain('已找到人物');
  expect(live).toContain('没有安装表情模型');
  expect(live).not.toContain('未见正脸');
  expect(document.getElementById('set-mocap_face')!.textContent).toContain('没有安装表情模型');
});

it.each(['http_401', 'http_403'])('says that the service refused the token (%s)', async (reason) => {
  health({ ok: false, reason });
  render(pane(), { wrapper: WithQuery });
  expect(await screen.findByText(/^视频动捕服务现在用不了（动捕服务不接受已保存的令牌/)).toBeTruthy();
});
