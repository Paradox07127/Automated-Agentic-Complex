import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlobalHotkeys, HOTKEY_IDS, pauseHotkeys } from '../src/common/desktop-hotkey.ts';

const ID = HOTKEY_IDS.quickInput;

function setup(refuse: Set<string>) {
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
    platform: 'mac',
  });
  /** The user presses `accel`: the handler of the key registered under it, if any. */
  const press = (accel: string) => held.get(accel)?.();
  return { calls, hotkey, press };
}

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
