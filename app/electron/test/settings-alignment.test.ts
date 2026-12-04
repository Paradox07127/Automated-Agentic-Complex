// The settings table (settings.ts ROWS over ITEMS): each web row has its item, and what the notify and avatar_click rows
// hold.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteContent } from '../src/common/notify.ts';
import {
  current, desktopBubble, parseChanges, planSave, Rejection, rowById, ROWS, type SettingValue, snapshot, validProxyUrl,
} from '../src/common/settings.ts';
import type { AnnounceKind } from '../src/common/stack-source.ts';

test('every web row has an item, each web id and each config key once', () => {
  for (const row of ROWS) assert.ok(row.item, row.id);
  assert.equal(new Set(ROWS.map((r) => r.id)).size, ROWS.length);
  assert.equal(new Set(ROWS.map((r) => r.item.key)).size, ROWS.length);
  assert.equal(rowById('hk_look')?.item.key, 'hotkey_look');
});

test('every notify kind\'s key is a hot setting with a web row; notify_reminder defaults to sound', () => {
  for (const kind of ['done', 'waiting', 'error', 'brief', 'reminder'] as AnnounceKind[]) {
    const key = noteContent({ id: 'n', kind, text: '', sound: false, sessionId: null, traceId: null, commitmentId: null }).groupId;
    const row = ROWS.find((r) => r.item.key === key);
    assert.ok(row, key);
    assert.equal(row.item.restart, 'none', key);
  }
  assert.equal(rowById('n_remind')?.item.key, 'notify_reminder');
  assert.equal(rowById('n_remind')?.item.control.value, 'sound');
});

test('avatar_click: a hot choice of 角色互动 and 打开快速输入 on the character page, interact by default', () => {
  const row = rowById('avatar_click');
  assert.ok(row);
  assert.equal(row.item.key, 'avatar_click');
  assert.equal(row.group, '@character');
  assert.equal(row.item.restart, 'none');
  assert.deepEqual(row.item.control, { kind: 'choice', options: [['interact', '角色互动'], ['quick_input', '打开快速输入']], value: 'interact' });
});

test('代理 is a text row of 服务 that restarts the backend: empty, or an http(s)/socks5(h) proxy URL with host and port, no credentials', () => {
  const row = rowById('proxy')!;
  assert.deepEqual([row.group, row.item.key, row.item.restart, row.item.control.kind, row.item.control.value], ['services', 'proxy_url', 'backend', 'text', '']);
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

test('a change of any avatar-restart row restarts the renderer; viewport only when where she may go changes', () => {
  for (const [key, value] of [['scene_mode', 'box'], ['scene_parallax', false], ['render_ssaa', false], ['speech_expressions', false]] as const) {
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
  assert.deepEqual(planSave({}, null, { hotkey_quick_input: 'command+k' }), { write: {}, effects: [], restart: 'none', error: '⌘K 已被「命令面板」占用' });
  assert.deepEqual(planSave({}, null, { hotkey_look: 'control+k' }, 'windows'), { write: {}, effects: [], restart: 'none', error: 'Ctrl+K 已被「命令面板」占用' });
  assert.equal(planSave({}, null, { hotkey_look: 'control+k' }).error, undefined);
});

test('a stored hot key that is not a name shows the default, and the status quotes the stored value as it is', () => {
  const state = current({ hotkey_look: 1, hotkey_selection: 'nonsense+q' }, null);
  assert.equal(state.values.hotkey_look, 'control+option+l');
  assert.deepEqual(state.broken, { hk_look: '1', hk_sel: 'nonsense+q' });
});

test('idle_low_fps is off by default: she runs at the full frame rate while idle', () => {
  assert.equal(current({}, null).values.idle_low_fps, false);
});

test('展示方式 is 全身 or 半身 on the character page, 活动模式 only stay or roam, and 半身 has its own camera rows', () => {
  assert.deepEqual([rowById('beh.framing')?.group, rowById('beh.framing')?.item.key, rowById('beh.framing')?.item.control],
    ['@character', 'framing', { kind: 'choice', options: [['full', '全身'], ['bust', '半身']], value: 'full' }]);
  assert.deepEqual(rowById('beh.stay')?.item.control, { kind: 'choice', options: [['stay', '原地停驻'], ['roam', '自由活动']], value: 'roam' });
  // The old 半身固定 value is not kept: it reads as the default.
  assert.deepEqual([current({ stay_mode: 'bust' }, null).values.stay_mode, current({ stay_mode: 'bust' }, null).values.framing], ['roam', 'full']);
  const slider = (id: string) => {
    const c = rowById(id)!.item.control;
    return c.kind === 'slider' ? [rowById(id)!.item.key, c.min, c.max, c.step, c.value] : null;
  };
  assert.deepEqual(['rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov', 'rnd.pitch'].map(slider), [
    ['bust_camera_yaw', -180, 180, 0.5, 0], ['bust_camera_pitch', -30, 30, 0.5, 0], ['bust_camera_distance', 0.5, 3, 0.05, 1],
    ['bust_camera_fov', 20, 60, 1, 35], ['render_camera_pitch', -20, 20, 0.5, 0]]);
  // One camera a framing: no presets, no 裁切, no 半身 zoom.
  for (const id of ['rnd.cam', 'rnd.bustZoom', 'rnd.bustCut']) assert.equal(rowById(id), undefined, id);
});

test('主光 yaw, pitch and strength are slider rows: yaw ±180° and pitch ±60° by 1°, strength 25–200 % by 5 %', () => {
  const slider = (id: string) => {
    const c = rowById(id)!.item.control;
    return c.kind === 'slider' ? [rowById(id)!.item.key, c.min, c.max, c.step, c.format, c.value] : null;
  };
  assert.deepEqual(['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength'].map(slider), [
    ['render_light_yaw', -180, 180, 1, 'degrees', 0], ['render_light_pitch', -60, 60, 1, 'degrees', 0],
    ['render_light_strength', 0.25, 2, 0.05, 'percent', 1]]);
  const values = current({ render_light_yaw: -180, render_light_pitch: 61, render_light_strength: 2 }, null).values;
  assert.deepEqual([values.render_light_yaw, values.render_light_pitch, values.render_light_strength], [-180, 0, 2]);
  // The old dropdown strings are not kept: they read as the default.
  const old = current({ render_light_yaw: '15', render_light_strength: '1.25' }, null).values;
  assert.deepEqual([old.render_light_yaw, old.render_light_strength], [0, 1]);
});

test('桌面浮层: 状态图标, then 对话气泡 on and 气泡透明度 60–100 % by 5, 90 % by default; desktop.onState carries the bubble\'s', () => {
  const row = (id: string) => [rowById(id)?.group, rowById(id)?.item.key, rowById(id)?.item.label, rowById(id)?.item.control];
  assert.deepEqual(['beh.rail', 'beh.bubble', 'beh.bubbleOpacity'].map(row), [
    ['@character', 'desktop_presence', '状态图标', { kind: 'toggle', value: true }],
    ['@character', 'desktop_bubble', '对话气泡', { kind: 'toggle', value: true }],
    ['@character', 'desktop_bubble_opacity', '气泡透明度', { kind: 'slider', min: 0.6, max: 1, step: 0.05, format: 'percent', value: 0.9 }]]);
  const ids = ROWS.map((r) => r.id), at = ids.indexOf('beh.rail');
  assert.deepEqual(ids.slice(at, at + 3), ['beh.rail', 'beh.bubble', 'beh.bubbleOpacity']);
  assert.deepEqual(desktopBubble({}), { showBubble: true, bubbleOpacity: 0.9 });
  assert.deepEqual(desktopBubble({ desktop_bubble: false, desktop_bubble_opacity: 0.6 }), { showBubble: false, bubbleOpacity: 0.6 });
  // A stored value out of range reads as the default.
  assert.deepEqual(desktopBubble({ desktop_bubble_opacity: 0.3 }), { showBubble: true, bubbleOpacity: 0.9 });
});
