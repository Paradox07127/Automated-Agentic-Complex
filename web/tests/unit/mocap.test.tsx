import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MocapCaptureResult } from '../../src/bridge/protocol';
import { MocapTry } from '../../src/pages/mmd/MocapTry';
import { MmdPage } from '../../src/pages/mmd/Page';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

let bridge: AgenticComplexBridge;
const click = (el: Element) => act(async () => void fireEvent.click(el));
const pane = (over: { character?: string; hidden?: boolean } = {}) => <MocapTry character="voice_a" hidden={false} {...over} />;
async function begin() {
  await screen.findByRole('button', { name: 'Bilibili Dance' });
  await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
}

beforeEach(() => {
  pluginsOn('motion_capture');
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const up: ServiceRecord = { mode: 'url', url: 'http://127.0.0.1:48840', command: [], cwd: '' };
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: up, tts_openai: up, tts_breeze: up, motion: up, mocap: up, llm: up });
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' }]);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  setDevMode(true);
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it('makes a clip of the picked video, plays it on the stage and keeps it among her motions', async () => {
  const clip: MocapCaptureResult = { ok: true, id: 'gm-1', seconds: 2 };
  const request = vi.spyOn(bridge.agentd, 'request');
  const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(clip);
  const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(true);
  vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-1', displayName: 'dance.mp4' });
  render(pane(), { wrapper: WithQuery });
  await click(await screen.findByRole('radio', { name: '本地视频' }));
  await click(screen.getByRole('button', { name: '选择视频…' }));
  await click(screen.getByRole('button', { name: /开始提取/ }));
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ handle: 'h-1' }));
  await click(await screen.findByRole('button', { name: '播放' }));
  expect(play).toHaveBeenCalledWith('gm-1');
  await click(screen.getByRole('button', { name: '收藏' }));
  expect(request.mock.calls.map((c) => c.slice(0, 3))).toContainEqual(['PUT', '/motions/library/gm-1', { kept: true }]);
});

it('saves the hands and the face at once, for a follow under way and for the next clip', async () => {
  const request = vi.spyOn(bridge.agentd, 'request');
  render(pane(), { wrapper: WithQuery });
  await begin();
  await click(screen.getByRole('switch', { name: '3D 手指' }));
  await click(screen.getByRole('switch', { name: '表情与眼神' }));
  expect(request.mock.calls.map((c) => c.slice(0, 3))).toContainEqual(['PUT', '/mocap/settings', { include_hands: false }]);
  expect(request.mock.calls.map((c) => c.slice(0, 3))).toContainEqual(['PUT', '/mocap/settings', { include_face: false }]);
  cleanup();
  render(pane(), { wrapper: WithQuery });
  await waitFor(() => expect(screen.getByRole('switch', { name: '3D 手指' }).getAttribute('aria-checked')).toBe('false'));
});

it.each([[false], [true]])('shows the figures of a follow only in developer mode (%s)', async (dev) => {
  setDevMode(dev);
  render(pane(), { wrapper: WithQuery });
  await begin();
  const live = (await screen.findByRole('status', { name: '实时动捕状态' })).textContent!;
  for (const found of ['已找到人物', '桌面同步中']) expect(live).toContain(found);
  for (const figure of ['FPS', 'ms', '18 控']) expect(live.includes(figure)).toBe(dev);
});

/** Every way a live follow of the screen ends must close its capture. */
it.each(['停止跟跳', 'the tab is hidden', 'another character'])('ends the screen capture: %s', async (how) => {
  const start = vi.spyOn(bridge.mocap, 'startLive');
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const view = render(pane(), { wrapper: WithQuery });
  await begin();
  await waitFor(() => expect(push).toHaveBeenCalled());
  const { streamId } = start.mock.calls[0]![0];
  expect(stop).not.toHaveBeenCalled();
  if (how === '停止跟跳') await click(screen.getByRole('button', { name: /停止跟跳/ }));
  else if (how === 'the tab is hidden') view.rerender(pane({ hidden: true }));
  else view.rerender(pane({ character: 'si' }));
  expect(stop).toHaveBeenCalledWith({ streamId });
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  const sent = push.mock.calls.length;
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(push.mock.calls.length).toBe(sent);
});

it('goes on following while the main window is hidden', async () => {
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  render(pane(), { wrapper: WithQuery });
  await begin();
  await screen.findByRole('button', { name: /停止跟跳/ });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
  expect(stop).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /停止跟跳/ })).toBeTruthy();
});

it('a capture still opening when the character changes is closed and sends no frame', async () => {
  let opened!: (r: { ok: boolean; streamId: string }) => void;
  const start = vi.spyOn(bridge.mocap, 'startLive').mockReturnValue(new Promise((r) => (opened = r)));
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const view = render(pane(), { wrapper: WithQuery });
  await begin();
  const { streamId } = start.mock.calls[0]![0];
  view.rerender(pane({ character: 'si' }));
  await act(async () => opened({ ok: true, streamId }));
  expect(stop).toHaveBeenCalledWith({ streamId });
  expect(push).not.toHaveBeenCalled();
});

it('lets go of the pictures of the user’s windows while its tab is hidden', async () => {
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: '私人窗口', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AAAA' }]);
  const view = render(pane(), { wrapper: WithQuery });
  await screen.findByRole('button', { name: '私人窗口' });
  expect(view.container.querySelector('img')).not.toBeNull();
  view.rerender(pane({ hidden: true }));
  expect(view.container.querySelector('img')).toBeNull();
});

it.each<[string, (m: AgenticComplexBridge['mocap']) => unknown]>([
  ['does not open', (m) => vi.spyOn(m, 'startLive').mockResolvedValue({ ok: false, streamId: 's', reason: 'permission_denied' })],
  ['ends by itself', (m) => vi.spyOn(m, 'pushFrame').mockResolvedValue({ ok: false, streamId: 's', reason: 'offline' })],
  ['breaks off', (m) => vi.spyOn(m, 'pushFrame').mockRejectedValue({ code: 'offline' })],
])('a follow that %s says so, closes its capture and asks for no more frames', async (_, fail) => {
  fail(bridge.mocap);
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  render(pane(), { wrapper: WithQuery });
  await begin();
  await screen.findByRole('alert');
  expect(stop).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /开始实时跟跳/ })).toBeTruthy();
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(push.mock.calls.length).toBeLessThanOrEqual(1);
});

it('switching to 舞蹈库 ends the follow of the screen', async () => {
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const shell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' as const }, onRetry: vi.fn(), onDismiss: vi.fn() };
  mountPage(() => <MmdPage shell={shell} />, '/?still=1&view=mocap');
  await begin();
  await screen.findByRole('button', { name: /停止跟跳/ });
  await click(screen.getByRole('tab', { name: /舞蹈库/ }));
  expect(stop).toHaveBeenCalled();
});
