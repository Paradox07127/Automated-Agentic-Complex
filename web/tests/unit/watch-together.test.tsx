// 一起看: a window is picked and ended from 功能, and shown and ended beside her.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import type { WatchState } from '../../../protocol/ui-bridge/desktop.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { WatchRow } from '../../src/pages/settings/groups/Watch';
import { ChipRoot } from '../../src/surfaces/desktop/ChipRoot';
import { playItems } from '../../src/surfaces/desktop/cmd/actions';
import { runCmdAction, type RunItem } from '../../src/surfaces/desktop/cmd/ring/run';
import { desktopHarness, state } from './desktopHarness';
import { isDisabled, whyOff } from './dom';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

stubMatchMedia();
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;
beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const FILM = { window_id: 11, pid: 110, app: 'IINA', bundle_id: 'com.colliderli.iina', title: '星际穿越.mkv' };
const ON: WatchState = { watch: { id: 'w1', window: FILM, paused: false, sees: 'pictures' }, ended: null };
const click = (el: Element) => act(async () => void fireEvent.click(el));
const button = (name: string) => screen.getByRole('button', { name });
const posts = () => request.mock.calls.filter(([method]) => method === 'POST').map((c) => [c[1], c[2]]);
const draw = () => render(<SettingsHost><WatchRow /></SettingsHost>);

const pick = async () => {
  await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '看的窗口' }))).toBe(false));
  await click(screen.getByRole('button', { name: '看的窗口' }));
  await click(await screen.findByRole('option', { name: 'IINA · 星际穿越.mkv' }));
};

it('starts with the picked window alone, shows it, and ends', async () => {
  draw();
  expect(isDisabled(button('开始一起看'))).toBe(true);
  await pick();
  await click(button('开始一起看'));
  expect(posts()).toEqual([['/watch/start', { window: FILM }]]);
  await screen.findByText('正在一起看 · 星际穿越.mkv');
  expect([isDisabled(button('看的窗口')), whyOff(button('看的窗口'))]).toEqual([true, '结束这次一起看才能换窗口']);
  await click(button('结束一起看'));
  expect(posts().at(-1)![0]).toBe('/watch/stop');
  await waitFor(() => expect(isDisabled(button('开始一起看'))).toBe(true));
});

it('says when she reads the subtitles alone or sees nothing', async () => {
  const h = desktopHarness('#/settings');
  draw();
  for (const [sees, text] of [['words', '现在用的后台模型不能看图'], ['no_permission', '没有屏幕录制权限'], ['no_picture', '这会儿看不到画面 · 星际穿越.mkv']] as const) {
    await h.push.state(state({ watch: { watch: { ...ON.watch!, sees }, ended: null } }));
    expect(document.body.textContent).toContain(text);
  }
  await h.push.state(state({ watch: { watch: { ...ON.watch!, sees: 'words', paused: true }, ended: null } }));
  expect(document.body.textContent).toContain('已暂停');
});

it('says why she cannot begin, and keeps the picked window', async () => {
  draw();
  await pick();
  request.mockImplementation(async () => ({ status: 409, body: { error: 'quiet' }, error: { code: 'quiet' } }));
  await click(button('开始一起看'));
  await screen.findByText('请先结束免打扰');
  expect(isDisabled(button('开始一起看'))).toBe(false);
});

it('a start or an end that failed here is not said any more once the watch changes elsewhere', async () => {
  const elsewhere = (path: string) => act(async () => void await window.agenticComplex!.agentd.request('POST', path, { window: FILM }));
  const fail = () => request.mockImplementationOnce(async () => ({ status: 409, body: { error: 'hidden' }, error: { code: 'hidden' } }));
  draw();
  const row = screen.getByRole('group', { name: '一起看' });
  const idle = row.textContent;
  await pick();
  fail();
  await click(button('开始一起看'));
  await waitFor(() => expect(row.textContent).not.toBe(idle));
  await elsewhere('/watch/start');
  await waitFor(() => expect(row.textContent).toContain('正在一起看 · 星际穿越.mkv'));
  fail();
  await click(button('结束一起看'));
  await waitFor(() => expect(row.textContent).not.toContain('正在一起看 ·'));
  await elsewhere('/watch/stop');
  await waitFor(() => expect(row.textContent).not.toContain('请先显示角色'));
});

it('keeps each window in its place while the list is open, and the front one first otherwise; a long title is whole under the pointer', async () => {
  const long = `${'章'.repeat(31)}🎬 · 项目甲`;
  const [a, b] = [{ ...FILM, window_id: 1, title: long }, { ...FILM, window_id: 2, title: '乙' }];
  const read = vi.spyOn(window.agenticComplex!.app, 'watchWindows').mockResolvedValueOnce([a, b]).mockResolvedValue([b, { ...FILM, window_id: 3, title: '丙' }, a]);
  draw();
  await waitFor(() => expect(isDisabled(button('看的窗口'))).toBe(false));
  await click(button('看的窗口'));
  await screen.findByRole('option', { name: 'IINA · 丙' }, { timeout: 4000 });
  expect(read).toHaveBeenCalledTimes(2);
  const options = screen.getAllByRole('option').slice(1);
  expect(options.map((o) => o.textContent)).toEqual([`IINA · ${'章'.repeat(31)}🎬…`, 'IINA · 乙', 'IINA · 丙']);
  expect(options[0]!.title).toBe(`IINA · ${long}`);
  await click(button('看的窗口'));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3), { timeout: 4000 });
  await click(button('看的窗口'));
  expect(screen.getAllByRole('option').slice(1).map((o) => o.textContent)).toEqual(['IINA · 乙', 'IINA · 丙', `IINA · ${'章'.repeat(31)}🎬…`]);
});

it('has a mark beside her even with 有事才显示, which opens its card', async () => {
  const h = desktopHarness('#/chip');
  render(<ChipRoot />);
  await h.push.presence({ role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed: [], body: { activity: 'observe', mood: null, mood_why: null } } });
  await h.push.state(state({ showPresence: 'auto', watch: ON }));
  await click(button('一起看 · 星际穿越.mkv'));
  expect(h.openMain.mock.lastCall![0]).toMatch(/^\/features\?item=watchWindow/);
  await h.push.state(state({ showPresence: 'always', watch: ON }));
  expect(document.querySelectorAll('[data-item]:not([data-item="mood"])')).toHaveLength(1);
});

it('ends from the wheel', async () => {
  const items = (watch: WatchState) => playItems(state({ plugins: ['watch_together'], watch })).map((i) => i.label);
  expect(items({ watch: null, ended: null })[0]).toBe('一起看');
  expect(items(ON)[0]).toBe('结束一起看');
  await runCmdAction(playItems(state({ plugins: ['watch_together'], watch: ON }))[0] as RunItem, null, false);
  expect(posts().map((p) => p[0])).toEqual(['/watch/stop']);
});
