// 录热键 and the refused hot keys on the settings page (src/main/hotkeys/record.ts, `settings.recordHotkey`, `settings.read`'s
// statuses). A fake main window
// fed fake key events, a fake platform helper and a fake clock: no key reaches the system and no hot key is registered.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { handle } from '../src/common/bridge.ts';
import { GlobalHotkeys, HOTKEY_IDS, type KeyInput } from '../src/common/desktop-hotkey.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { HotkeyRecorder } from '../src/main/hotkeys/record.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settingsOps } from '../src/main/ops/settings.ts';
import { settle } from './wait.ts';

/** A key event as Electron's `before-input-event` gives it; `mods` holds c, a, s and m for control, alt, shift and meta. */
const key = (code: string, mods = '', type = 'keyDown'): KeyInput => ({ type, code, control: mods.includes('c'), alt: mods.includes('a'),
  shift: mods.includes('s'), meta: mods.includes('m') });

/** The main window's contents: `press` emits one key event and says whether the recorder kept it from the page. */
function window() {
  const contents = Object.assign(new EventEmitter(), { destroyed: false, isDestroyed() { return this.destroyed; } });
  const press = (input: KeyInput) => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, input);
    return prevented;
  };
  return { contents, press };
}

function setup(o: { modifiers?: FakeAnswer; noWindow?: boolean; platform?: 'mac' | 'windows' } = {}) {
  const w = window();
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const asked: string[] = [];
  /** Each `pause` port call. */
  const pauses: boolean[] = [];
  const recorder = new HotkeyRecorder({
    pause: (on) => pauses.push(on),
    helper: { request: async (op) => {
      asked.push(op);
      return o.modifiers ?? { ok: true, result: { alt: false, shift: false, control: false, meta: false } };
    } },
    clock: { after: (ms, fn) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    } },
    platform: o.platform ?? 'mac',
  });
  const record = (rightOption: boolean) => recorder.record(rightOption, o.noWindow ? null : w.contents as unknown as WebContents);
  return { ...w, timers, asked, pauses, recorder, record };
}

test('recording: null on Esc, after 15 s, when another recording starts, when the page goes, and with no main window', { timeout: 10_000 }, async () => {
  const esc = setup();
  const byEsc = esc.record(false);
  assert.equal(esc.press(key('Escape')), true);
  assert.equal(await byEsc, null);

  const late = setup();
  const byTimeout = late.record(false);
  late.timers[0]!.fn();
  assert.equal(await byTimeout, null);
  assert.equal(late.contents.listenerCount('before-input-event'), 0);

  const twice = setup();
  const first = twice.record(false);
  const second = twice.record(false);
  assert.equal(await first, null);
  twice.press(key('KeyQ', 'm'));
  assert.equal(await second, 'command+q');
  assert.equal(twice.contents.listenerCount('before-input-event'), 0);

  const away = setup();
  const navigated = away.record(false);
  away.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  away.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  away.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(await navigated, null);
  const gone = away.record(false);
  away.contents.emit('render-process-gone');
  assert.equal(await gone, null);
  const closed = away.record(false);
  away.contents.destroyed = true;
  away.contents.emit('destroyed');
  assert.equal(await closed, null);

  const cancelled = setup();
  const byCancel = cancelled.record(false);
  cancelled.recorder.cancel();
  assert.equal(await byCancel, null);

  assert.equal(await setup({ noWindow: true }).record(false), null);
});

test('hot key name: on Windows right Ctrl pressed and released alone is right_control, right Alt still right_option; not on macOS', { timeout: 10_000 }, async () => {
  const s = setup({ platform: 'windows' });
  const recorded = s.record(true);
  assert.equal(s.press(key('ControlRight', 'c')), false);
  assert.equal(s.press(key('ControlRight', '', 'keyUp')), false);
  assert.equal(await recorded, 'right_control');
  assert.deepEqual(s.asked, ['input.modifiers']);

  const alt = setup({ platform: 'windows' });
  const byAlt = alt.record(true);
  alt.press(key('AltRight', 'a'));
  alt.press(key('AltRight', '', 'keyUp'));
  assert.equal(await byAlt, 'right_option');

  // Right Ctrl with C is Ctrl+C, not right Ctrl alone.
  const combo = setup({ platform: 'windows' });
  const byCombo = combo.record(true);
  combo.press(key('ControlRight', 'c'));
  assert.equal(combo.press(key('KeyC', 'c')), true);
  combo.press(key('ControlRight', '', 'keyUp'));
  assert.equal(await byCombo, 'control+c');
  await settle(10);
  assert.deepEqual(combo.asked, []);

  for (const [platform, allowed] of [['windows', false], ['mac', true]] as const) {
    const no = setup({ platform });
    const none = no.record(allowed);
    no.press(key('ControlRight', 'c'));
    no.press(key('ControlRight', '', 'keyUp'));
    await settle(10);
    assert.deepEqual(no.asked, [], platform);
    no.recorder.cancel();
    assert.equal(await none, null);
  }
});

test('recording: our own global hot keys reach the recording, not their command, until it ends, times out or its page goes', { timeout: 10_000 }, async () => {
  // The system's table of global shortcuts: a held combination goes to its command and never to the focused window.
  const system = new Map<string, () => void>();
  const fired: string[] = [];
  const keys = new GlobalHotkeys({ register: (accel, fn) => !system.has(accel) && !!system.set(accel, fn),
    unregister: (accel) => { system.delete(accel); }, log: () => {}, platform: 'windows' });
  keys.register('control+option+s', HOTKEY_IDS.selection, () => fired.push('selection'));
  try {
    const s = setup({ platform: 'windows' });
    const pressS = () => {
      const held = system.get('Control+Alt+S');
      if (held) held();
      else s.press(key('KeyS', 'ca'));
    };
    const recorded = s.record(false);
    pressS();
    s.recorder.cancel();
    assert.equal(await recorded, 'control+option+s');
    assert.deepEqual(fired, []);
    pressS();
    assert.deepEqual(fired, ['selection']);

    for (const end of [() => s.timers.at(-1)!.fn(), () => s.contents.emit('render-process-gone'), () => s.recorder.cancel()]) {
      const ended = s.record(false);
      assert.equal(system.has('Control+Alt+S'), false);
      end();
      assert.equal(await ended, null);
      pressS();
    }
    assert.deepEqual(fired, ['selection', 'selection', 'selection', 'selection']);

    const closed = s.record(false);
    s.contents.destroyed = true;
    s.contents.emit('destroyed');
    assert.equal(await closed, null);
    pressS();
    assert.deepEqual(fired.length, 5);
  } finally {
    keys.stop();
  }
});

test('recording: the hold-to-talk key pauses for the recording and is taken again however it ends', { timeout: 10_000 }, async () => {
  const s = setup();
  const ends: [string, () => void][] = [
    ['a key', () => s.press(key('KeyQ', 'm'))], ['Esc', () => s.press(key('Escape'))], ['15 s', () => s.timers.at(-1)!.fn()],
    ['navigation', () => s.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })],
    ['crash', () => s.contents.emit('render-process-gone')], ['cancel', () => s.recorder.cancel()],
  ];
  for (const [name, end] of ends) {
    s.pauses.length = 0;
    const recorded = s.record(false);
    assert.deepEqual(s.pauses, [true], name);
    end();
    await recorded;
    assert.deepEqual(s.pauses, [true, false], name);
  }
  s.pauses.length = 0;
  const first = s.record(false);
  void s.record(false);
  await first;
  assert.deepEqual(s.pauses, [true, false, true], 'another recording takes over the pause');
  s.contents.destroyed = true;
  s.contents.emit('destroyed');
  assert.deepEqual(s.pauses, [true, false, true, false], 'the page closing ends it');
  const none = setup({ noWindow: true });
  await none.record(false);
  assert.deepEqual(none.pauses, [], 'no window pauses nothing');
});

/** settingsOps over a config.json in a temporary directory; `refused` stands for the hot keys the system did not take. */
function settings(o: { refused?: Record<string, string>; record?: OpsContext['recordHotkey']; platform?: 'mac' | 'windows' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'));
  const path = join(dir, 'config.json');
  const saved: [string, string][] = [];
  const recordings: boolean[] = [];
  const ctx = {
    surface: 'main', app: { version: '0.0.0', os: 'test' }, config: { path, supportDir: dir, devResources: null }, agentd: null, loginItem: { enabled: () => null, set: () => {} },
    saved: { fps: () => {}, hotkey: (k: string, n: string) => saved.push([k, n]) }, settingsChanges: silentSource, log: () => {},
    unregisteredHotkeys: () => o.refused ?? {},
    recordHotkey: o.record === undefined ? async (rightOption: boolean) => { recordings.push(rightOption); return 'control+option+k'; } : o.record,
    platform: o.platform ?? 'mac',
  } as unknown as OpsContext;
  const ops = new Map(Object.entries(settingsOps(ctx)));
  const page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  return { dir, path, saved, recordings, call, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('settings: a stored or default hot key the system refused reads as none with a status, and saving it again registers it again', async () => {
  const s = settings({ refused: { hotkey_click_through: 'control+option+p', hotkey_quick_input: 'control+option+space' } });
  try {
    writeFileSync(s.path, JSON.stringify({ hotkey_click_through: 'control+option+p' }));
    const read = await s.call('settings.read');
    assert.ok(read.ok);
    const value = read.value as { saved: Record<string, unknown>; statuses: Record<string, string> };
    assert.equal(value.saved.hk_pass, '');
    assert.equal(value.statuses.hk_pass, '快捷键「⌃⌥P」未能注册，可能已被其他应用占用，请更换');
    // A default the system refused reads the same, though config.json does not store it.
    assert.equal(value.saved.hk_quick, '');
    assert.equal(value.statuses.hk_quick, '快捷键「⌃⌥Space」未能注册，可能已被其他应用占用，请更换');
    assert.equal(value.saved.hk_wheel, '⌃⌥R');
    assert.equal(value.statuses.hk_wheel, undefined);
    // The refused name is no one's: another row may take it.
    assert.deepEqual(await s.call('settings.validateHotkey', 'hk_wheel', '⌃⌥P'), { ok: true, value: { ok: true } });
    const saved = await s.call('settings.save', { hk_pass: '⌃⌥P' });
    assert.deepEqual(saved, { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(s.saved, [['hotkey_click_through', 'control+option+p']]);
    assert.equal(JSON.parse(readFileSync(s.path, 'utf8')).hotkey_click_through, 'control+option+p');
  } finally { s.done(); }
});

test('settings: a global key on one of the main window\'s fixed keys is refused by the check and by a direct save; others are set', async () => {
  for (const [platform, taken, free] of [
    ['mac', [['⌘K', '搜索'], ['⌘0', '主页'], ['⌘1', '每日简报'], ['⌘6', '功能'], ['⌘N', '任务'], ['⌘F', '搜索']], ['⌘7', '⌘⇧1', '⌃1', '⌃⌥N', '⌥F']],
    ['windows', [['⌃K', '搜索'], ['⌃4', '角色'], ['⌃N', '任务'], ['⌃F', '搜索']], ['⌃7', '⌃⌥1', '⌃⇧N', '⌥F']],
  ] as const) {
    const s = settings({ platform });
    try {
      writeFileSync(s.path, '{}');
      for (const [combo, other] of taken) {
        assert.deepEqual(await s.call('settings.validateHotkey', 'hk_quick', combo), { ok: true, value: { ok: false, conflictWith: other } }, `${platform} ${combo}`);
        const saved = await s.call('settings.save', { hk_quick: combo });
        assert.ok(saved.ok && typeof (saved.value as { error?: unknown }).error === 'string', `${platform} ${combo}: ${JSON.stringify(saved)}`);
      }
      assert.deepEqual(JSON.parse(readFileSync(s.path, 'utf8')), {}, platform);
      for (const combo of free) {
        assert.deepEqual(await s.call('settings.validateHotkey', 'hk_quick', combo), { ok: true, value: { ok: true } }, `${platform} ${combo}`);
        assert.deepEqual(await s.call('settings.save', { hk_quick: combo }), { ok: true, value: { restart: 'none', notApplied: [] } }, `${platform} ${combo}`);
      }
    } finally { s.done(); }
  }
});

test('settings: a fixed main-window key already stored as a global key stays as stored, and other rows still save', async () => {
  const s = settings();
  try {
    writeFileSync(s.path, JSON.stringify({ hotkey_quick_input: 'command+1' }));
    const read = await s.call('settings.read');
    assert.ok(read.ok);
    const value = read.value as { saved: Record<string, unknown>; statuses: Record<string, string> };
    assert.equal(value.saved.hk_quick, '⌘1');
    assert.equal(value.statuses.hk_quick, undefined);
    assert.deepEqual(await s.call('settings.save', { hk_wheel: '⌃⌥J', mute: true }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.deepEqual(JSON.parse(readFileSync(s.path, 'utf8')), { hotkey_quick_input: 'command+1', hotkey_radial_menu: 'control+option+j', mute: true });
  } finally { s.done(); }
});
