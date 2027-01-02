import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserWindow } from 'electron';
import { Inbox, MENU_STATE_DEFAULTS } from '../src/common/menus.ts';
import { windowHotkeys } from '../src/common/settings.ts';
import { appMenu, pageShortcut } from '../src/main/menus/app.ts';
import { makeOverlay } from '../src/main/platform/index.ts';
import { SettingsChanges, type MenuItem, type MenuPorts } from '../src/main/menus/items.ts';
import { openAnnouncement, shellMenus } from '../src/main/menus/shell.ts';
import { trayContextMenu } from '../src/main/menus/tray.ts';
import { settle } from './wait.ts';

const ports = (calls: string[] = []): MenuPorts => ({ openMain: (route) => calls.push(route), quit: () => calls.push('quit') });
function find(menu: MenuItem[], label: string): MenuItem {
  const found = menu.find((i) => i.label === label);
  assert.ok(found, `no item ${label}`);
  return found;
}
const click = (i: MenuItem) => (i.click as () => void)();

test('menus: with a config error 打开主窗口, 诊断 and 退出 still work', () => {
  const calls: string[] = [];
  const menu = trayContextMenu('mac', { ...MENU_STATE_DEFAULTS, configError: '服务 tts 的地址无效' }, ports(calls), windowHotkeys({}, 'mac'));
  for (const label of ['打开主窗口', '诊断', '退出 Agentic Complex']) click(find(menu, label));
  assert.deepEqual(calls, ['/home', '/diag', 'quit']);
});

test('an announcement marks that one read at agentd and opens its session, one without a session leads nowhere, a new version to 关于', () => {
  const posts: string[] = [], calls: string[] = [];
  const recent = new Inbox({ json: async (_method, path, body) => { posts.push(`${path} ${JSON.stringify(body)}`); return { status: 200, body: {} }; } }, () => {});
  recent.receive({ event: 'inbox', id: '1', data: JSON.stringify({ unread: null, recent: [
    { id: 'b', text: '第 2 条', at: 2, session_id: null, unread: true }, { id: 'a', text: '第 1 条', at: 1, session_id: 'own:a&b', unread: true },
    { id: 'app-update', text: '发现新版本 0.3.0', at: 0, session_id: null, unread: true }] }) });
  for (const id of ['a', 'b', 'app-update']) openAnnouncement(recent, (route) => calls.push(route), id);
  assert.deepEqual(calls, ['/tasks?sel=own:a%26b&focus=task-own:a%26b', '/settings?group=about&item=update&focus=set-update']);
  assert.deepEqual(posts, ['/desktop/inbox/read {"id":"a"}', '/desktop/inbox/read {"id":"b"}', '/desktop/inbox/read {"id":"app-update"}']);
});

test('the tray menu brings her back while hidden and hides her while she is there', () => {
  const asked: boolean[] = [];
  const menu = (state: object) => trayContextMenu('windows', { ...MENU_STATE_DEFAULTS, ...state }, { ...ports(), setHidden: (hidden) => asked.push(hidden) }, windowHotkeys({}, 'windows'));
  click(find(menu({ avatarHidden: true }), '显示角色'));
  click(find(menu({ avatarConnected: true }), '隐藏角色'));
  assert.deepEqual(asked, [false, true]);
  assert.equal(find(menu({}), '隐藏角色').enabled, false);
  assert.deepEqual(menu({}).filter((i) => i.accelerator), [], 'the page keys work in the main window alone');
});

test('reconnecting keeps cleared chat badges clear and recovers missed messages after a failed read', async () => {
  const alert = { id: 'a', text: '提醒', at: 1, unread: true };
  const old = { recent: [alert], unread: { count: 1, text: '旧对话' } };
  const cleared = { recent: [{ ...alert, unread: false }], unread: null };
  const slow = Promise.withResolvers<void>();
  let answer: Promise<{ status: number; body: typeof old | typeof cleared }> = slow.promise.then(() => ({ status: 200, body: old }));
  const inbox = new Inbox({ json: () => answer }, () => {});
  const push = (event: string, value: object) => inbox.receive({ event, id: null, data: JSON.stringify(value) });
  const previews: string[] = [];
  inbox.onChange = () => previews.push(inbox.unread()?.text ?? '');
  push('stream', { latest_seq: 20 });
  answer = Promise.resolve({ status: 200, body: cleared });
  push('stream', { latest_seq: 3 });
  push('inbox', { seq: 1, ...old });
  await settle();
  push('inbox', { seq: 2, ...old });
  slow.resolve();
  await settle();
  assert.ok(!previews.includes('旧对话'));

  answer = Promise.reject(new Error('offline'));
  push('stream', { latest_seq: 6 });
  push('inbox', { seq: 5, recent: [alert], unread: { count: 1, text: '新对话' } });
  await settle();
  assert.equal(inbox.unread()?.text, '新对话');
  answer = Promise.resolve({ status: 200, body: old });
  push('stream', { latest_seq: 6 });
  push('inbox', { seq: 7, ...cleared });
  await settle();
  assert.equal(inbox.unread(), null);
});

test('menus: ⌘W closes the focused window, never a desktop overlay', () => {
  const close = (appMenu(ports(), windowHotkeys({}, 'mac'))[1]!.submenu as MenuItem[])[0]!;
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

test('menus: a page opens with its saved key and no other, from the Mac menu and in the Windows window', () => {
  const key = (k: string, mods: object = { control: true }) => ({ type: 'keyDown', key: k, code: '', control: false, alt: false, shift: false, meta: false, ...mods });
  const keys = windowHotkeys({ key_page_chat: 'control+shift+j', key_page_memory: '' }, 'windows');
  assert.deepEqual(['1', '5', ',', '9'].map((k) => pageShortcut('windows', key(k), () => keys)), ['/overview', '/tasks', '/settings', null]);
  assert.deepEqual([key('2'), key('3'), key('1', { control: true, alt: true }), key('J', { control: true, shift: true })].map((k) => pageShortcut('windows', k, () => keys)), [null, null, null, '/chat']);
  assert.equal(pageShortcut('mac', key('1'), () => keys), null);
  assert.equal(pageShortcut('windows', key('', {}), () => keys), null, 'a key without a name is not the one a cleared shortcut waits for');
  const go = appMenu(ports(), windowHotkeys({ key_page_chat: 'command+shift+bracketleft', key_page_memory: '' }, 'mac'))[3]!.submenu as MenuItem[];
  assert.deepEqual(['go.chat', 'go.memory', 'go.tasks'].map((id) => go.find((i) => i.id === id)!.accelerator), ['Shift+Command+[', undefined, 'Command+5']);
});

test('重置角色位置 in half-body view tells of a failed save and moves her only after a successful retry', async () => {
  const notices: string[] = [], changes: unknown[] = [];
  let moved = 0;
  const menus = shellMenus({
    desktop: () => null, placer: () => ({ resetPosition: () => { moved++; } }),
    bust: () => true, saveSettings: async (rows: unknown) => changes.push(rows) === 1 ? { error: 'write_failed' } : {},
    notice: (_id: string, title: string) => notices.push(title),
  } as unknown as Parameters<typeof shellMenus>[0]);
  const reset = find(trayContextMenu('mac', MENU_STATE_DEFAULTS, menus.ports(), windowHotkeys({}, 'mac')), '重置角色位置');
  click(reset);
  await settle();
  assert.match(notices[0] ?? '', /半身.*保存/);
  assert.equal(moved, 0);
  click(reset);
  await settle();
  assert.deepEqual(changes, [{ 'rnd.bustRise': 0 }, { 'rnd.bustRise': 0 }]);
  assert.deepEqual([moved, notices.length], [1, 1]);
});

test('the native menu keeps recovery available without the console and reserves diagnostics for developers', () => {
  for (const platform of ['mac', 'windows'] as const) {
    const calls: string[] = [];
    const menu = (devMode: boolean) => trayContextMenu(platform, { ...MENU_STATE_DEFAULTS, devMode }, {
      ...ports(calls), resetPosition: () => calls.push('position'), resetPanels: () => calls.push('panels'),
      restartChildren: () => calls.push('restart'), checkUpdates: () => calls.push('updates'),
    }, windowHotkeys({}, platform));
    const normal = menu(false);
    assert.deepEqual(normal.filter(i => i.type !== 'separator').map(i => i.id),
      ['home', 'visibility', 'resetPosition', 'resetPanels', 'restartChildren', 'settings', 'checkUpdates', 'quit']);
    for (const i of normal) if (i.enabled) click(i);
    assert.deepEqual(calls, ['/home', 'position', 'panels', 'restart', '/settings', 'updates', 'quit']);
    for (const label of ['诊断', '对话轮次']) click(find(menu(true), label));
    assert.deepEqual(calls.slice(-2), ['/diag', '/diag?tab=turns']);
  }
});

test('the menu bar icon tells of every open microphone, also one that opened by itself and hears nobody yet', () => {
  const icons: string[] = [], pushToTalk = { speaking: false, recorder: { recording: false } };
  const menus = shellMenus({ pushToTalk, link: { hidden: false, clickThroughAll: false }, switcher: { busy: false }, observation: { state: { quiet: false } },
    processes: () => ({}), setIcon: (file: string) => icons.push(file) } as unknown as Parameters<typeof shellMenus>[0]);
  for (const open of [false, true, false]) {
    pushToTalk.recorder.recording = open;
    menus.refreshIcon();
  }
  assert.notEqual(icons[1], icons[0]);
  assert.equal(icons[2], icons[0]);
});

test('the pages hear of a changed setting by its row and of the game dailies, which have none', () => {
  const changes = new SettingsChanges(), heard: unknown[] = [];
  changes.subscribe((e) => heard.push(JSON.parse(e.data)));
  changes.changed(['dailies']);
  changes.changed(['not_a_setting']);
  assert.deepEqual(heard, [{ ids: ['dailies'] }]);
});
