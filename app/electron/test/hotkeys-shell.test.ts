// The desktop commands' global hot keys (src/main/hotkeys/shell.ts) over a fake globalShortcut: no real hot key is registered.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pauseHotkeys } from '../src/common/desktop-hotkey.ts';
import { itemLabel } from '../src/common/settings.ts';
import { shellHotkeys, type ShellHotkeysOptions } from '../src/main/hotkeys/shell.ts';

function setup(settings: Record<string, unknown>, over: Partial<ShellHotkeysOptions> = {}, taken = new Set<string>()) {
  const held = new Map<string, () => void>(), notices: string[] = [], kept: [string, string][] = [];
  const hotkeys = shellHotkeys({
    shortcut: { register: (accel, fn) => !taken.has(accel) && !held.has(accel) && !!held.set(accel, fn), unregister: (accel) => held.delete(accel) },
    settings: () => settings, context: null, avatarHidden: () => false, setHidden: () => {}, quickInput: () => null, toggleClickThrough: () => {}, dance: () => {}, talk: () => {}, log: () => {},
    notify: (_title, body) => notices.push(body), kept: (key, name) => kept.push([key, name]), ...over,
  });
  return { held, taken, hotkeys, notices, kept };
}

test('按一下说话\'s key opens the microphone only while voice can record; a save takes, a refusal is reported', () => {
  let taps = 0;
  const s = setup({ hotkey_talk: 'control+option+t' }, { talk: () => { taps += 1; } });
  assert.ok(!s.held.has('Control+Alt+T'), 'voice off at launch');
  s.hotkeys!.talk(true);
  s.held.get('Control+Alt+T')!();
  assert.equal(taps, 1);
  s.hotkeys!.saved('hotkey_talk', 'control+option+y');
  assert.deepEqual([s.held.has('Control+Alt+T'), s.held.has('Control+Alt+Y')], [false, true]);
  s.hotkeys!.talk(false);
  s.hotkeys!.saved('hotkey_talk', 'control+option+u');
  assert.ok(!s.held.has('Control+Alt+Y') && !s.held.has('Control+Alt+U'), 'voice off');
  s.taken.add('Control+Alt+U');
  s.hotkeys!.talk(true);
  assert.deepEqual(s.hotkeys!.failed(), { hotkey_talk: 'control+option+u' });
  s.hotkeys!.stop();
  assert.equal(s.held.size, 0);
});

test('only the selection asked for last opens the input box, and none once the keys are let go', async () => {
  const reads: ((text: string) => void)[] = [], opened: unknown[] = [];
  const s = setup({ hotkey_selection: 'control+option+s' }, {
    context: { readSelection: () => new Promise((resolve) => { reads.push((message) => resolve({ decision: { kind: 'refused', message }, app: null })); }) } as unknown as ShellHotkeysOptions['context'],
    quickInput: () => (command) => { opened.push(command); },
  });
  const press = s.held.get('Control+Alt+S')!;
  press();
  press();
  reads[1]!('second');
  reads[0]!('first');
  await new Promise(setImmediate);
  assert.deepEqual([opened.length, JSON.stringify(opened).includes('second')], [1, true]);
  press();
  s.hotkeys.stop();
  reads[2]!('third');
  await new Promise(setImmediate);
  assert.equal(opened.length, 1);
});

test('the dance keys are left to other programs while the dance plug-in is off, but for the one that opens its page', () => {
  const pressed: string[] = [], names = { toggle: 'f1', next: 'f2', previous: 'f3', stop: 'f4', page: 'f5' };
  const settings = Object.fromEntries(Object.entries(names).map(([what, key]) => [`hotkey_dance_${what}`, `control+option+${key}`]));
  const s = setup({ ...settings, plugins: { dance: false } }, { dance: (what) => pressed.push(what) });
  const held = () => [...s.held.keys()].filter((accel) => /^Control\+Alt\+F\d$/.test(accel)).map((accel) => accel.slice(-2)).sort();
  assert.deepEqual(held(), ['F5']);
  s.hotkeys.saved('hotkey_dance_next', 'control+option+f6');
  assert.deepEqual(held(), ['F5'], 'saved while off');
  s.hotkeys.dance(true);
  assert.deepEqual(held(), ['F1', 'F3', 'F4', 'F5', 'F6']);
  for (const press of s.held.values()) press();
  assert.deepEqual(pressed.sort(), ['next', 'page', 'previous', 'stop', 'toggle']);
  s.taken.add('Control+Alt+F7');
  s.hotkeys.saved('hotkey_dance_next', 'control+option+f7');
  s.hotkeys.dance(false);
  assert.deepEqual([held(), s.hotkeys.failed()], [['F5'], {}]);
  s.hotkeys.dance(true);
  assert.deepEqual(held(), ['F1', 'F3', 'F4', 'F5', 'F6'], 'the name kept');
  s.hotkeys.stop();
  assert.equal(s.held.size, 0);
});

test('her hot key hides her at once', () => {
  const hides: unknown[] = [];
  const s = setup({ hotkey_toggle_avatar: 'control+option+h' }, { setHidden: (hidden, reason, atOnce) => { hides.push([hidden, reason, atOnce]); } });
  s.held.get('Control+Alt+H')!();
  assert.deepEqual(hides, [[true, 'user', true]]);
});

test('the keys that read the screen say so while no plug-in can answer, and are left to other programs with 屏幕识读 off', () => {
  let said = 0;
  const keys = { hotkey_look: 'control+option+l', hotkey_selection: 'control+option+s' };
  const s = setup(keys, { unanswered: () => { said += 1; } });
  s.held.get('Control+Alt+L')!();
  s.held.get('Control+Alt+S')!();
  assert.equal(said, 2);
  assert.ok(!setup(keys).held.has('Control+Alt+L'));
});

test('refused keys give one notification with every name, none again when the keys are registered anew, and one when the user saves a taken one', () => {
  const taken = new Set(['Control+Alt+F7', 'Control+Alt+F8']);
  const settings = { hotkey_quick_input: 'control+option+f7', hotkey_toggle_avatar: 'control+option+f8' };
  const s = setup(settings, {}, taken);
  assert.equal(s.notices.length, 1);
  for (const key of Object.keys(settings)) assert.ok(s.notices[0]!.includes(itemLabel(key)), s.notices[0]);
  s.hotkeys.stop();
  const again = setup(settings, {}, taken);
  assert.deepEqual([again.notices, again.hotkeys.failed()], [[], settings]);
  again.hotkeys.saved('hotkey_quick_input', 'control+option+f8');
  assert.equal(again.notices.length, 1);
  assert.ok(!again.notices[0]!.includes(itemLabel('hotkey_toggle_avatar')), again.notices[0]);
  again.hotkeys.saved('hotkey_quick_input', 'control+option+f9');
  assert.deepEqual([again.notices.length, again.held.has('Control+Alt+F9')], [1, true]);
  again.hotkeys.stop();
});

test('按一下说话\'s taken key is told at launch in the one notification with the others, before agentd runs, and not again once it does', () => {
  const settings = { hotkey_quick_input: 'control+option+f3', hotkey_talk: 'control+option+f4' };
  const s = setup(settings, {}, new Set(['Control+Alt+F3', 'Control+Alt+F4']));
  assert.equal(s.notices.length, 1);
  for (const key of Object.keys(settings)) assert.ok(s.notices[0]!.includes(itemLabel(key)), s.notices[0]);
  s.hotkeys.talk(false);
  s.hotkeys.talk(true);
  assert.deepEqual([s.notices.length, s.hotkeys.failed()], [1, settings]);
  s.hotkeys.stop();
  const off = setup({ hotkey_talk: 'control+option+f2', plugins: { voice: false } }, {}, new Set(['Control+Alt+F2']));
  assert.deepEqual(off.notices, [], 'voice is off: its key does nothing');
  off.hotkeys.stop();
});

test('a recording releases every key and takes them back; a key saved meanwhile registers then, or is told as taken', () => {
  let opened = 0;
  const s = setup({ hotkey_quick_input: 'control+option+f5' }, { quickInput: () => () => { opened += 1; } });
  s.held.get('Control+Alt+F5')!();
  assert.equal(opened, 1);
  const before = [...s.held.keys()].sort();
  pauseHotkeys(true);
  assert.equal(s.held.size, 0);
  pauseHotkeys(false);
  assert.deepEqual([...s.held.keys()].sort(), before);
  pauseHotkeys(true);
  s.taken.add('Control+Alt+F6');
  s.hotkeys.saved('hotkey_quick_input', 'control+option+f6');
  assert.deepEqual([s.held.size, s.notices.length], [0, 0]);
  pauseHotkeys(false);
  assert.deepEqual([s.notices.length, s.hotkeys.failed()], [1, { hotkey_quick_input: 'control+option+f6' }]);
  s.hotkeys.stop();
  assert.equal(s.held.size, 0);
});

test('a new key another program holds leaves the old one working, in config.json too, and says so once; a swap of two of our keys is no refusal', async () => {
  const s = setup({ hotkey_quick_input: 'control+option+f1', hotkey_toggle_avatar: 'control+option+f2', hotkey_talk: 'control+option+f3' }, {}, new Set(['Control+Alt+F9']));
  s.hotkeys.talk(true);
  for (const [key, old] of [['hotkey_quick_input', 'F1'], ['hotkey_talk', 'F3']] as const) {
    s.notices.length = s.kept.length = 0;
    s.hotkeys.saved(key, 'control+option+f9');
    assert.deepEqual([s.held.has(`Control+Alt+${old}`), s.kept, s.notices.length], [true, [[key, `control+option+${old.toLowerCase()}`]], 1], key);
    assert.ok(s.notices[0]!.includes(old), s.notices[0]);
  }
  s.hotkeys.talk(false);
  s.hotkeys.talk(true);
  assert.ok(s.held.has('Control+Alt+F3'), 'the key kept is the one voice takes next');
  s.kept.length = 0;
  for (const [key, name] of [['hotkey_quick_input', 'f9'], ['hotkey_toggle_avatar', 'f1']]) s.hotkeys.saved(key!, `control+option+${name}`);
  assert.deepEqual([s.held.has('Control+Alt+F1'), s.held.has('Control+Alt+F2'), s.kept], [true, true,
    [['hotkey_quick_input', 'control+option+f1'], ['hotkey_toggle_avatar', 'control+option+f2']]], 'a key that had to stay is not given to the next row');
  await null;
  s.kept.length = 0;
  // A swap in one save, as settings.save hands it on: each key, then the first again.
  for (const [key, name] of [['hotkey_quick_input', 'f2'], ['hotkey_toggle_avatar', 'f1'], ['hotkey_quick_input', 'f2']]) s.hotkeys.saved(key!, `control+option+${name}`);
  assert.deepEqual([s.held.has('Control+Alt+F1'), s.held.has('Control+Alt+F2'), s.kept], [true, true, []]);
  pauseHotkeys(true);
  s.hotkeys.saved('hotkey_quick_input', 'control+option+f9');
  pauseHotkeys(false);
  assert.deepEqual([s.held.has('Control+Alt+F2'), s.kept], [true, [['hotkey_quick_input', 'control+option+f2']]], 'saved while a key was recorded');
  s.hotkeys.saved('hotkey_quick_input', '');
  assert.ok(!s.held.has('Control+Alt+F2'), 'cleared');
  s.hotkeys.stop();
  assert.equal(s.held.size, 0);
});
