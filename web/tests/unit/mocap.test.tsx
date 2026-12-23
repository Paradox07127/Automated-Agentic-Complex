import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MocapCaptureResult } from '../../src/bridge/protocol';
import { MocapTry } from '../../src/pages/mmd/MocapTry';
import { MmdPage } from '../../src/pages/mmd/Page';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';
import { pluginsOn, pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

let bridge: AgenticComplexBridge;
const click = (el: Element) => act(async () => void fireEvent.click(el));
const pane = (over: { character?: string; hidden?: boolean } = {}) => <MocapTry character="voice_a" toast={vi.fn()} hidden={false} {...over} />;
async function begin() {
  await screen.findByRole('button', { name: 'Bilibili Dance' });
  await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
}

beforeEach(() => {
  pluginsOn('motion_capture');
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const up: ServiceRecord = { mode: 'url', url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' };
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: up, tts_api: up, tts_openai: up, tts_breeze: up, motion: up, mocap: up, llm: up });
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' }]);
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it('makes a clip of the picked video and plays it on the stage', async () => {
  const clip: MocapCaptureResult = { ok: true, id: 'mc-1', seconds: 2, frames: 60, engine: 'instant', hasHands: true, hasFace: false, faceFrames: 0, quality: {}, timingMs: {} };
  const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(clip);
  const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(true);
  vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-1', displayName: 'dance.mp4' });
  render(pane());
  await click(await screen.findByRole('radio', { name: '本地视频' }));
  await click(screen.getByRole('button', { name: '选择视频…' }));
  await click(screen.getByRole('button', { name: /开始提取/ }));
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ handle: 'h-1' }));
  await click(await screen.findByRole('button', { name: '播放' }));
  expect(play).toHaveBeenCalledWith('mc-1');
});

/** Every way a live follow of the screen ends must close its capture. */
it.each(['停止跟跳', 'the tab is hidden', 'the window is hidden', 'another character'])('ends the screen capture: %s', async (how) => {
  const start = vi.spyOn(bridge.mocap, 'startLive');
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const view = render(pane());
  await begin();
  await waitFor(() => expect(push).toHaveBeenCalled());
  const { streamId } = start.mock.calls[0]![0];
  expect(stop).not.toHaveBeenCalled();
  if (how === '停止跟跳') await click(screen.getByRole('button', { name: /停止跟跳/ }));
  else if (how === 'the tab is hidden') view.rerender(pane({ hidden: true }));
  else if (how === 'another character') view.rerender(pane({ character: 'si' }));
  else {
    visibility.mockReturnValue('hidden');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
  }
  expect(stop).toHaveBeenCalledWith({ streamId });
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  const sent = push.mock.calls.length;
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(push.mock.calls.length).toBe(sent);
});

it('a capture still opening when the character changes is closed and sends no frame', async () => {
  let opened!: (r: { ok: boolean; streamId: string }) => void;
  const start = vi.spyOn(bridge.mocap, 'startLive').mockReturnValue(new Promise((r) => (opened = r)));
  const push = vi.spyOn(bridge.mocap, 'pushFrame');
  const stop = vi.spyOn(bridge.mocap, 'stopLive');
  const view = render(pane());
  await begin();
  const { streamId } = start.mock.calls[0]![0];
  view.rerender(pane({ character: 'si' }));
  await act(async () => opened({ ok: true, streamId }));
  expect(stop).toHaveBeenCalledWith({ streamId });
  expect(push).not.toHaveBeenCalled();
});

it('lets go of the pictures of the user’s windows while its tab is hidden', async () => {
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: '私人窗口', kind: 'window', thumbnailDataUrl: 'data:image/png;base64,AAAA' }]);
  const view = render(pane());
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
  render(pane());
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
  const router = createRouter({ routeTree: createRootRoute({ component: () => <MmdPage shell={shell} /> }), history: createMemoryHistory({ initialEntries: ['/?still=1&view=mocap'] }) });
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  await begin();
  await screen.findByRole('button', { name: /停止跟跳/ });
  await click(screen.getByRole('tab', { name: /舞蹈库/ }));
  expect(stop).toHaveBeenCalled();
});
