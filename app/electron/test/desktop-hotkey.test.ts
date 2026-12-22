// The global hot keys (src/common/desktop-hotkey.ts), registered and updated: the config.json name as an Electron
// accelerator, an empty name registers nothing, a bad or refused one logs, notifies through `notify` and is remembered.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlobalHotkeys, HOTKEY_IDS, pauseHotkeys } from '../src/common/desktop-hotkey.ts';
import type { ShellPlatform } from '../../../protocol/ui-bridge/shell.mts';

const ID = HOTKEY_IDS.quickInput;

function setup(refuse = new Set<string>(), platform: ShellPlatform = 'mac') {
  const calls: unknown[][] = [];
  const held = new Map<string, () => void>();
  const hotkey = new GlobalHotkeys({
    register: (accel, fn) => {
      calls.push(['register', accel]);
      if (refuse.has(accel)) return false;
      held.set(accel, fn);
      return true;
    },
    unregister: (accel) => { held.delete(accel); calls.push(['unregister', accel]); },
    log: (line) => calls.push(['log', line]),
    notify: (title, body) => calls.push(['notify', title, body]),
    platform,
  });
  /** The user presses `accel`: the handler of the key registered under it, if any. */
  const press = (accel: string) => held.get(accel)?.();
  return { calls, hotkey, press };
}

test('a bad name and one another program holds log and notify; both are remembered', () => {
  let { calls, hotkey } = setup();
  hotkey.register('right_option', ID, () => calls.push(['show']));
  assert.deepEqual(calls, [['log', 'HOTKEY bad_hotkey right_option'],
    ['notify', '快速输入快捷键注册失败', '右⌥ 不是有效的快捷键格式，请前往「设置 › 快捷键」修改']]);
  assert.equal(hotkey.failed.get(ID), 'right_option');
  ({ calls, hotkey } = setup(new Set(['Control+Alt+Space'])));
  hotkey.register('control+option+space', ID, () => calls.push(['show']));
  assert.deepEqual(calls, [['register', 'Control+Alt+Space'], ['log', `HOTKEY hotkey_failed id=${ID} key=control+option+space`],
    ['notify', '快速输入快捷键注册失败', '⌃⌥Space 可能已被其他应用占用，请前往「设置 › 快捷键」更换']]);
  assert.equal(hotkey.failed.get(ID), 'control+option+space');
  ({ calls, hotkey } = setup(new Set(['Control+Alt+Space']), 'windows'));
  hotkey.register('control+option+space', ID, () => calls.push(['show']));
  assert.deepEqual(calls.at(-1), ['notify', '快速输入快捷键注册失败', 'Ctrl+Alt+Space 可能已被其他应用占用，请前往「设置 › 快捷键」更换']);
});

test('a pause for a recording releases the held keys; a key saved meanwhile registers at the resume, and fails then if another program took it', () => {
  const refuse = new Set<string>();
  const { calls, hotkey, press } = setup(refuse);
  hotkey.register('control+option+space', ID, () => calls.push(['show']));
  press('Control+Alt+Space');
  pauseHotkeys(true);
  press('Control+Alt+Space');
  hotkey.update('control+option+f9', ID);
  refuse.add('Control+Alt+F9');
  pauseHotkeys(false);
  hotkey.stop();
  assert.deepEqual(calls, [['register', 'Control+Alt+Space'], ['show'], ['unregister', 'Control+Alt+Space'],
    ['log', `HOTKEY updated ${ID} control+option+f9`], ['register', 'Control+Alt+F9'], ['log', `HOTKEY hotkey_failed id=${ID} key=control+option+f9`],
    ['notify', '快速输入快捷键注册失败', '⌃⌥F9 可能已被其他应用占用，请前往「设置 › 快捷键」更换']]);
  assert.equal(hotkey.failed.get(ID), 'control+option+f9');
});

test('update unregisters the held key first, and stop leaves none registered', () => {
  const { calls, hotkey, press } = setup();
  hotkey.register('control+option+space', ID, () => calls.push(['show']));
  press('Control+Alt+Space');
  hotkey.update('control+option+f9', ID);
  press('Control+Alt+Space');
  press('Control+Alt+F9');
  hotkey.stop();
  hotkey.stop();
  press('Control+Alt+F9');
  assert.deepEqual(calls, [['register', 'Control+Alt+Space'], ['show'],
    ['unregister', 'Control+Alt+Space'], ['register', 'Control+Alt+F9'], ['log', `HOTKEY updated ${ID} control+option+f9`], ['show'],
    ['unregister', 'Control+Alt+F9']]);
  assert.equal(hotkey.failed.has(ID), false);
});
