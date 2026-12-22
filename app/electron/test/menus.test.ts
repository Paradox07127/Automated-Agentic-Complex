import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import type { ChildState } from '../src/common/agentd.ts';
import { iconState, MENU_STATE_DEFAULTS, processStatus, type MenuBarStatus, type MenuState } from '../src/common/menus.ts';
import { PLUGIN_IDS, type Plugins } from '../src/common/plugins.ts';
import { appMenu, pageShortcut } from '../src/main/menus/app.ts';
import { makeOverlay } from '../src/main/platform/index.ts';
import { type MenuItem, type MenuPorts } from '../src/main/menus/items.ts';
import { trayContextMenu } from '../src/main/menus/tray.ts';

/** MenuBarMenuState.sample. */
const SAMPLE: MenuState = {
  ...MENU_STATE_DEFAULTS,
  recent: [{ id: 'a1', text: 'claude:agentd 在等你批准', time: '14:35', unread: true },
    { id: 'a2', text: 'codex 会话没能启动', time: '14:40', unread: true },
    { id: 'a3', text: 'HostLink 的 click 已经接上', time: '14:32', unread: false },
    { id: 'a4', text: '已跳转到 Terminal', time: '14:20', unread: false },
    { id: 'a5', text: 'TTS 隧道断开', time: '14:03', unread: false }],
  characters: [{ id: 'aster', name: '示例甲' }, { id: 'birch', name: '示例乙' }],
  currentCharacter: 'aster',
  devMode: true,
};

/** Every port, each recording its call; `without` leaves ports out. */
function ports(without: (keyof MenuPorts)[] = []) {
  const calls: string[] = [];
  const rec = (name: string) => (...args: unknown[]) => { calls.push(args.length ? `${name} ${args.map((a) => JSON.stringify(a)).join(' ')}` : name); };
  const all: MenuPorts = {
    openMain: rec('openMain'), quit: rec('quit'),
    openAnnouncement: rec('openAnnouncement'), markAllAnnouncementsRead: rec('markAllAnnouncementsRead'),
    resetPosition: rec('resetPosition'), switchCharacter: rec('switchCharacter'),
    restartChildren: rec('restartChildren'), resetPanels: rec('resetPanels'),
  };
  for (const key of without) delete all[key];
  return { calls, ports: all };
}

const titles = (menu: MenuItem[]) => menu.filter((i) => i.type !== 'separator').map((i) => i.label);
const deepTitles = (menu: MenuItem[]): string[] =>
  menu.flatMap((i) => (i.type === 'separator' ? [] : [i.label!, ...deepTitles((i.submenu as MenuItem[] | undefined) ?? [])]));
function find(menu: MenuItem[], label: string): MenuItem {
  const found = menu.find((i) => i.label === label);
  assert.ok(found, `no item ${label}`);
  return found;
}
const click = (i: MenuItem) => (i.click as () => void)();
/** Lets a port's promise settle. */

test('menus: a config error keeps only the error, 打开主页, 诊断, 重启后台服务与角色 (greyed: no child was started) and 退出', () => {
  const h = ports();
  const menu = trayContextMenu('mac', { ...SAMPLE, configError: '服务 tts 的地址无效' }, h.ports);
  assert.deepEqual(titles(menu), ['配置错误：服务 tts 的地址无效', '打开主页', '诊断', '重启后台服务与角色', '退出 Agentic Complex']);
  assert.equal(find(menu, '配置错误：服务 tts 的地址无效').enabled, false);
  assert.equal(find(menu, '重启后台服务与角色').enabled, false);
  assert.equal(find(trayContextMenu('mac', SAMPLE, h.ports), '重启后台服务与角色').enabled, true);
  for (const label of ['打开主页', '诊断', '退出 Agentic Complex']) click(find(menu, label));
  assert.deepEqual(h.calls, ['openMain "/home"', 'openMain "/diag"', 'quit']);
});

test('menus: 诊断 and 对话轮次 only in 开发者模式, 诊断 kept on a config error; no 免打扰, the desktop status column has it', () => {
  const off = { ...SAMPLE, devMode: false };
  for (const s of [SAMPLE, off]) assert.ok(!deepTitles(trayContextMenu('mac', s, ports().ports)).includes('免打扰'));
  assert.deepEqual(titles(trayContextMenu('mac', off, ports().ports)), ['打开主页', '对话', '最近消息', '重置角色位置', '重置桌面浮窗', '切换角色', '设置…',
    '检查更新', '重启后台服务与角色', '退出 Agentic Complex']);
  for (const label of ['诊断', '对话轮次']) assert.ok(titles(trayContextMenu('mac', SAMPLE, ports().ports)).includes(label), label);
  assert.deepEqual(titles(trayContextMenu('windows', off, ports().ports)), titles(trayContextMenu('mac', off, ports().ports)));
  assert.ok(titles(trayContextMenu('mac', { ...off, configError: 'x' }, ports().ports)).includes('诊断'));
});

test('menus: ⌘W closes the focused window, never a desktop overlay', () => {
  const close = (appMenu(ports().ports, Object.fromEntries(PLUGIN_IDS.map((id) => [id, true])) as Plugins)[1]!.submenu as MenuItem[])[0]!;
  const closed: string[] = [];
  const win = (name: string) => ({ close: () => closed.push(name), setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, setIgnoreMouseEvents() {},
    setHiddenInMissionControl() {} }) as unknown as BrowserWindow;
  const main = win('main'), console = win('console');
  makeOverlay(console, 'console', null, 'mac');
  const press = close.click as (item: unknown, focused: BrowserWindow | undefined, event: unknown) => void;
  press(close, console, {});
  press(close, undefined, {});
  press(close, main, {});
  assert.deepEqual(closed, ['main']);
});

test('menus: on Windows Ctrl+0–4 and Ctrl+, open the app menu\'s pages, gated by the plug-ins alike; the Mac\'s menu has its own', () => {
  const on = Object.fromEntries(PLUGIN_IDS.map((id) => [id, true])) as Plugins;
  const key = (k: string, mods: Partial<Record<'control' | 'alt' | 'shift' | 'meta', boolean>> = { control: true }, type = 'keyDown') =>
    ({ type, key: k, control: false, alt: false, shift: false, meta: false, ...mods });
  const routes = ['0', '1', '2', '3', '4', ',', '5', '6', '7'].map((k) => pageShortcut('windows', key(k), on));
  assert.deepEqual(routes, ['/home', '/overview', '/chat', '/memory', '/character', '/settings', '/tasks', '/features', null]);
  const h = ports();
  for (const m of [appMenu(h.ports, on)[0]!, appMenu(h.ports, on)[3]!]) for (const i of m.submenu as MenuItem[]) if (i.id !== 'quit' && i.click) click(i);
  assert.deepEqual(h.calls.map((c) => JSON.parse(c.slice('openMain '.length)) as string).sort(), routes.filter((r) => r !== null).sort(),
    'the same pages as the menu');
  assert.equal(pageShortcut('windows', key('1'), { ...on, daily_brief: false }), null, 'its plug-in is off');
  for (const mods of [{}, { control: true, shift: true }, { control: true, alt: true }, { meta: true }]) {
    assert.equal(pageShortcut('windows', key('2', mods), on), null, JSON.stringify(mods));
  }
  assert.equal(pageShortcut('windows', key('2', { control: true }, 'keyUp'), on), null);
  assert.equal(pageShortcut('mac', key('2'), on), null);
});

test('menu bar icon: a renderer stopped with nothing to draw is not restarting; agentd stopped and the renderer starting or in backoff are', () => {
  const status = (agentd: ChildState, avatar: ChildState): MenuBarStatus => ({
    ...processStatus(false, agentd, avatar, [avatar, agentd]), pendingApprovals: 0, recording: false, avatarHidden: false,
    switching: false, observationPaused: false, meetingMode: false, clickThroughAll: false, quietUntil: null,
  });
  const running = { kind: 'running' } as const;
  assert.equal(status(running, { kind: 'stopped' }).restarting, false);
  assert.equal(iconState(status(running, { kind: 'stopped' })), 'normal');
  assert.equal(iconState({ ...status(running, { kind: 'stopped' }), quietUntil: 1 }), 'quiet');
  assert.equal(iconState({ ...status(running, { kind: 'stopped' }), avatarHidden: true }), 'hidden');
  assert.equal(iconState(status(running, running)), 'normal');
  assert.equal(iconState(status(running, { kind: 'starting' })), 'restarting');
  assert.equal(iconState(status(running, { kind: 'backoff', seconds: 1 })), 'restarting');
  assert.equal(iconState(status({ kind: 'stopped' }, running)), 'restarting');
});
