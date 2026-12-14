// The settings table (settings.ts ROWS over ITEMS): each web row has its item, and what the notify and avatar_click rows
// hold.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteContent } from '../src/common/notify.ts';
import {
  current, desktopBubble, parseChanges, planSave, proxyUrlProblem, Rejection, rowById, ROWS, schema, type SettingValue, snapshot, validProxyUrl,
} from '../src/common/settings.ts';
import type { AnnounceKind } from '../src/common/stack-source.ts';

test('every web row has an item, each web id and each config key once', () => {
  for (const row of ROWS) assert.ok(row.item, row.id);
  assert.equal(new Set(ROWS.map((r) => r.id)).size, ROWS.length);
  assert.equal(new Set(ROWS.map((r) => r.item.key)).size, ROWS.length);
  assert.equal(rowById('hk_look')?.item.key, 'hotkey_look');
});

test('麦克风 saves an input id as given, empty following the system, and the next press reads it without a restart', () => {
  assert.equal(rowById('micDevice')?.item.key, 'mic_device');
  assert.equal(schema().find((r) => r.id === 'micDevice')?.default, '');
  assert.equal(current({}, null).values.mic_device, '');
  assert.deepEqual(parseChanges({ micDevice: 'AppleUSBAudioEngine:Generic:USB Headset:1100000:2' }, () => {}),
    { mic_device: 'AppleUSBAudioEngine:Generic:USB Headset:1100000:2' });
  assert.deepEqual(planSave({ mic_device: 'USB-Headset' }, null, { mic_device: '' }), { write: { mic_device: '' }, effects: [], restart: 'none' });
});

test('every notify kind\'s key is a hot setting with a web row', () => {
  for (const kind of ['done', 'waiting', 'error', 'brief', 'reminder'] as AnnounceKind[]) {
    const key = noteContent({ id: 'n', kind, text: '', sound: false, sessionId: null, traceId: null, commitmentId: null }).groupId;
    const row = ROWS.find((r) => r.item.key === key);
    assert.ok(row, key);
    assert.equal(row.item.restart, 'none', key);
  }
});

test('the notify rows are general', () => {
  const rows = schema();
  for (const id of ['n_done', 'n_appr', 'n_err', 'n_brief', 'n_remind', 'sysnotify']) {
    assert.equal(rows.find((r) => r.id === id)!.group, 'general', id);
  }
  assert.equal(rows.find((r) => r.id === 'n_brief')!.label, '简短消息');
});

test('代理 is empty, or an http(s)/socks5(h) proxy URL with host and port, no credentials', () => {
  for (const [given, kept] of [['', ''], ['http://127.0.0.1:7890', 'http://127.0.0.1:7890'], ['https://Proxy.Corp:8443', 'https://proxy.corp:8443'],
    ['http://proxy.corp:8080/', 'http://proxy.corp:8080'], ['http://proxy.corp:80', 'http://proxy.corp'],
    ['socks5://127.0.0.1:1080', 'socks5://127.0.0.1:1080'], ['socks5h://Proxy.Corp:1080/', 'socks5h://proxy.corp:1080']]) {
    assert.deepEqual(parseChanges({ proxy: given }, () => {}), { proxy_url: kept }, given);
  }
  for (const bad of ['ftp://127.0.0.1:21', '127.0.0.1:7890', 'http://proxy:1/path', 'http://proxy:1?x=1', ' http://proxy:1', 'http://', 'http://pro xy:1',
    'http://h\\p', 'http://h:1\\', 'http://a:b@h:8080', 'socks5h://u:p@proxy:1080', 'http://u@h:1', 'http://@h:1']) {
    assert.throws(() => parseChanges({ proxy: bad }, () => {}), (e: unknown) => e instanceof Rejection && /http:\/\/、https:\/\/、socks5:\/\/ 或 socks5h:\/\//.test(e.message), bad);
  }
  assert.equal(validProxyUrl('http://h\\p'), false);
  assert.equal(current({ proxy_url: 'socks5://x:1' }, null).values.proxy_url, 'socks5://x:1');
  assert.equal(current({ proxy_url: 'http://x:1' }, null).values.proxy_url, 'http://x:1');
  assert.equal((snapshot({ proxy_url: 'http://alice:s3cret@proxy.example:8080' }, null, true).saved as Record<string, unknown>).proxy, '');
});

test('a refused 代理 names why: the scheme, a user or password, or more than host and port', () => {
  const why = Object.fromEntries(['', 'socks5h://Proxy.Corp:1080/', 'ftp://127.0.0.1:21', '127.0.0.1:7890', 'http://a:b@h:8080', 'http://@h:1',
    'http://proxy:1/path', 'http://proxy:1?x=1', ' http://proxy:1', 'http://', 'http://h\\p'].map((v) => [v, proxyUrlProblem(v)]));
  assert.deepEqual(why, { '': null, 'socks5h://Proxy.Corp:1080/': null, 'ftp://127.0.0.1:21': 'scheme', '127.0.0.1:7890': 'scheme',
    'http://a:b@h:8080': 'credentials', 'http://@h:1': 'credentials', 'http://proxy:1/path': 'form', 'http://proxy:1?x=1': 'form',
    ' http://proxy:1': 'form', 'http://': 'form', 'http://h\\p': 'form' });
});

test('a change of any avatar-restart row restarts the renderer; viewport only when where she may go changes', () => {
  for (const [key, value] of [['scene_mode', 'box'], ['scene_parallax', false], ['render_aa', 'ssaa'], ['speech_expressions', false]] as const) {
    const plan = planSave({}, null, { [key]: value });
    assert.ok(plan.effects.some((e) => e.kind === 'restartAvatar'), key);
    assert.equal(plan.restart, 'avatar', key);
  }
  assert.ok(!planSave({}, null, { viewport: 'fullscreen' }).effects.some((e) => e.kind === 'restartAvatar'));
  assert.equal(planSave({}, null, { viewport: 'window' }).restart, 'avatar');
});

test('a save that narrows window text or screenshot consent revokes them in agentd', () => {
  const revokes = (saved: Record<string, SettingValue>, changes: Record<string, SettingValue>) =>
    planSave(saved, null, changes).effects.filter((e) => e.kind === 'revoke');
  assert.deepEqual(revokes({ share_window_text: true, screen_context_level: 'focused' }, { screen_context_level: 'status' }),
    [{ kind: 'revoke', revoke: 'window_text', key: 'screen_context_level' }]);
  assert.deepEqual(revokes({ share_window_text: true, share_screenshots: true }, { share_window_text: false, share_screenshots: false }),
    [{ kind: 'revoke', revoke: 'window_text', key: 'share_window_text' }, { kind: 'revoke', revoke: 'screenshots', key: 'share_screenshots' }]);
  assert.deepEqual(revokes({ share_window_text: false }, { share_window_text: true, share_screenshots: true }), []);
});

test('a save that puts a global hot key on the page\'s palette shortcut is refused', () => {
  assert.deepEqual(planSave({}, null, { hotkey_quick_input: 'command+k' }), { write: {}, effects: [], restart: 'none', error: '⌘K 已被「搜索」占用' });
  assert.deepEqual(planSave({}, null, { hotkey_look: 'control+k' }, 'windows'), { write: {}, effects: [], restart: 'none', error: 'Ctrl+K 已被「搜索」占用' });
  assert.equal(planSave({}, null, { hotkey_look: 'control+k' }).error, undefined);
});

test('a stored hot key that is not a name shows the default, and the status quotes the stored value as it is', () => {
  const state = current({ hotkey_look: 1, hotkey_selection: 'nonsense+q' }, null);
  assert.equal(state.values.hotkey_look, 'control+option+l');
  assert.deepEqual(state.broken, { hk_look: '1', hk_sel: 'nonsense+q' });
});

test('a stored 主光 value outside its slider\'s range reads as the default', () => {
  const values = current({ render_light_yaw: -180, render_light_pitch: 61, render_light_strength: 2 }, null).values;
  assert.deepEqual([values.render_light_yaw, values.render_light_pitch, values.render_light_strength], [-180, 0, 2]);
});

test('a stored key no row reads is ignored: the page and the values are those of the same config without it', () => {
  const kept = { render_outline: 'subtle' }, stored = { ...kept, render_ambient: 'screen', render_light_wrap: true, render_resolution: 'display' };
  assert.deepEqual(current(stored, null).values, current(kept, null).values);
  assert.deepEqual(snapshot(stored, null, true), snapshot(kept, null, true));
  assert.equal(planSave(stored, null, { render_outline: 'contrast' }).error, undefined);
});

test('desktop.onState carries 对话气泡 and its opacity; a stored opacity out of range reads as the default', () => {
  assert.deepEqual(desktopBubble({}), { showBubble: true, bubbleOpacity: 0.9 });
  assert.deepEqual(desktopBubble({ desktop_bubble: false, desktop_bubble_opacity: 0.6 }), { showBubble: false, bubbleOpacity: 0.6 });
  // A stored value out of range reads as the default.
  assert.deepEqual(desktopBubble({ desktop_bubble_opacity: 0.3 }), { showBubble: true, bubbleOpacity: 0.9 });
});
