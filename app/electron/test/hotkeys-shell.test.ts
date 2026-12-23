// The desktop commands' global hot keys (src/main/hotkeys/shell.ts) over a fake globalShortcut: no real hot key is registered.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shellHotkeys, type ShellHotkeysOptions } from '../src/main/hotkeys/shell.ts';

function setup(settings: Record<string, unknown>, over: Partial<ShellHotkeysOptions> = {}) {
  const held = new Map<string, () => void>(), taken = new Set<string>();
  const hotkeys = shellHotkeys({
    argv: [], shortcut: { register: (accel, fn) => !taken.has(accel) && !!held.set(accel, fn), unregister: (accel) => held.delete(accel) },
    settings: () => settings, context: null, avatarHidden: () => false, setHidden: () => {}, quickInput: () => null, talk: () => {}, log: () => {}, ...over,
  });
  return { held, taken, hotkeys };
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

test('--no-attention (test and host runs) takes no hot key from the user', () => {
  assert.deepEqual([setup({}, { argv: ['--no-attention'] }).held.size, setup({}).held.size > 0], [0, true]);
});
