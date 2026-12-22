// The menus' state, ports and menu bar icon as index.ts wires them (src/main/menus/shell.ts) on fake ports: the menu
// state, the status icon, the menu actions' features, appearance switches, pending approvals and recording.
// No menu pops up and no tray icon is set: the icon is the bitmap handed to `setIcon`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ObservationState } from '../src/common/desktop-action.ts';
import { Inbox } from '../src/common/menus.ts';
import type { SwitchOutcome } from '../src/common/switch.ts';
import { iconBitmap } from '../src/main/menus/icon.ts';
import type { MenuItem } from '../src/main/menus/items.ts';
import { shellMenus, type ShellMenusOptions } from '../src/main/menus/shell.ts';
import { trayContextMenu } from '../src/main/menus/tray.ts';
import { settle } from './wait.ts';

function find(menu: MenuItem[], label: string): MenuItem {
  const found = menu.find((i) => i.label === label);
  assert.ok(found, `no item ${label}`);
  return found;
}
const sub = (menu: MenuItem[], label: string) => find(menu, label).submenu as MenuItem[];
const click = (i: MenuItem) => (i.click as () => void)();

/** Shell menus on fake ports; `calls` records what the ports were asked, `icons` each icon set. */
function setup(over: Partial<ShellMenusOptions> = {}) {
  const calls: string[] = [];
  const icons: ReturnType<typeof iconBitmap>[] = [];
  /** `GET /state` reads. */
  const loads = { n: 0 };
  const link = {
    hidden: false, clickThroughAll: false, currentCharacter: 'aster' as string | null,
  };
  const state: ObservationState = { pausedUntil: null, meeting: false, off: false, quietUntil: null };
  const observation = {
    state, quietUntil: () => state.quietUntil,
    load: async () => { loads.n += 1; },
  };
  /** What the next switch comes to. */
  const outcome: { next: SwitchOutcome } = { next: { kind: 'switched' } };
  const switcher = { busy: false, switchOutcome: async (id: string) => { calls.push(`switch ${id}`); return outcome.next; } };
  const pushToTalk = { held: false };
  const desktop = { resetOffsets: () => calls.push('resetOffsets') };
  const options: ShellMenusOptions = {
    characters: () => [{ id: 'aster', name: '示例甲' }, { id: 'birch', name: '示例乙' }], currentCharacter: () => link.currentCharacter,
    processes: () => ({ agentdConnected: true, childFailed: false, restarting: false }),
    link, switcher, observation, pushToTalk,
    desktop: () => desktop, placer: () => null,
    restartChildren: () => calls.push('restartChildren'),
    openMain: (route) => calls.push(`openMain ${route}`), quit: () => calls.push('quit'),
    notice: (id, title) => calls.push(`notice ${id} ${title}`),
    setIcon: (icon) => icons.push(icon),
    recent: new Inbox(null, () => {}),
    ...over,
  };
  const menus = shellMenus(options);
  return { menus, calls, icons, loads, link, state, switcher, pushToTalk, outcome };
}

test('a character pick that fails says why on the stack; one that switched or was superseded says nothing', async () => {
  const h = setup();
  const pick = async (next: SwitchOutcome) => {
    h.calls.length = 0;
    h.outcome.next = next;
    h.menus.ports().switchCharacter!('birch');
    await settle();
    return h.calls;
  };
  assert.deepEqual(await pick({ kind: 'switched' }), ['switch birch']);
  assert.deepEqual(await pick({ kind: 'superseded' }), ['switch birch']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'prepare', reason: '正在导入动作，请在导入完成后再切换角色' }),
    ['switch birch', 'notice switch-failed 未能切换至 示例乙：正在导入动作，请在导入完成后再切换角色']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'avatar', reason: 'timeout' }),
    ['switch birch', 'notice switch-failed 未能切换至 示例乙：角色没有及时响应，请再试一次；仍不行请在托盘菜单选「重启后台服务与角色」']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'avatar', reason: 'not_connected' }),
    ['switch birch', 'notice switch-failed 未能切换至 示例乙：角色还没有准备好，请稍等几秒再试；仍不行请在托盘菜单选「重启后台服务与角色」']);
  assert.deepEqual(await pick({ kind: 'noAvatar' }),
    ['switch birch', 'notice switch-failed 未能切换至 示例乙：角色还没有准备好，请稍等几秒再试；仍不行请在托盘菜单选「重启后台服务与角色」']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'prepare', reason: 'unknown_character' }),
    ['switch birch', 'notice switch-failed 未能切换至 示例乙：角色库里没有这个角色']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'prepare', reason: 'not_in_table' }), ['switch birch', 'notice switch-failed 未能切换至 示例乙']);
  assert.deepEqual(await pick({ kind: 'failed', stage: 'commit', reason: '' }), ['switch birch', 'notice switch-failed 未能切换至 示例乙']);
});

/** agentd's feed `inbox` event with these 最近消息 rows (at: local 14:mm on 2026-11-20). */
const inboxEvent = (rows: [number, number, string | null, boolean][]) => ({ event: 'inbox', id: '1', data: JSON.stringify({ seq: 1, unread: null,
  recent: rows.map(([n, m, session, unread]) => ({ id: `announce-${n}`, text: `第 ${n} 条`, at: new Date(2026, 10, 20, 14, m).getTime() / 1000, session_id: session, unread })) }) });

test('最近消息: agentd\'s rows, newest first; a pick asks agentd to mark it read and selects its session; 全部标为已读', async () => {
  const posts: string[] = [];
  const recent = new Inbox({ json: async (method, path, body) => { posts.push(`${method} ${path} ${JSON.stringify(body)}`); return { status: 200, body: { session_id: null } }; } }, () => {});
  const h = setup({ recent });
  recent.receive(inboxEvent([[2, 36, null, true], [1, 35, 'own:a&b', true]]));
  const s = h.menus.state();
  assert.deepEqual(s.recent, [{ id: 'announce-2', text: '第 2 条', time: '14:36', unread: true },
    { id: 'announce-1', text: '第 1 条', time: '14:35', unread: true }]);
  const rows = sub(trayContextMenu('mac', s, h.menus.ports()), '最近消息');
  assert.deepEqual(rows.map((i) => [i.label, i.sublabel]), [['● 第 2 条', '14:36'], ['● 第 1 条', '14:35'],
    [undefined, undefined], ['全部标为已读', undefined]]);
  click(find(rows, '● 第 1 条'));
  click(find(rows, '● 第 2 条'));
  // SessionPanel.show(select:): the sessions route with `sel`; one without a session leads nowhere.
  assert.deepEqual(h.calls, ['openMain /overview?sel=own:a%26b&focus=task-own:a%26b']);
  recent.receive(inboxEvent([[3, 37, null, true], [2, 36, null, false], [1, 35, 'own:a&b', false]]));
  click(find(sub(trayContextMenu('mac', h.menus.state(), h.menus.ports()), '最近消息'), '全部标为已读'));
  await settle();
  assert.deepEqual(posts, ['POST /desktop/inbox/read {"id":"announce-1"}', 'POST /desktop/inbox/read {"id":"announce-2"}',
    'POST /desktop/inbox/read {"all":true}']);
  recent.receive(inboxEvent([[3, 37, null, false], [2, 36, null, false], [1, 35, 'own:a&b', false]]));
  assert.equal(find(sub(trayContextMenu('mac', h.menus.state(), h.menus.ports()), '最近消息'), '全部标为已读').enabled, false);
  assert.deepEqual(setup().menus.state().recent, []);
});
