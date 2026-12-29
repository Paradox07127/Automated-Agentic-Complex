// main/message-box.ts on a fake addon.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Box, messageBoxes } from '../src/main/message-box.ts';

const box: Box = { type: 'question', message: 'Restart now?', buttons: ['Restart', 'Later'], defaultId: 0, cancelId: 1 };

test('a box already on screen is not shown twice: asking again is the answer to leave things as they are', async () => {
  const shown: ((button: number) => void)[] = [];
  const ask = messageBoxes({ showAlert: (_json, onAnswer) => { shown.push(onAnswer); } }, () => assert.fail('Electron\'s box holds the main process'));
  const first = ask(box);
  assert.equal(await ask(box), 1);
  assert.equal(shown.length, 1);
  shown[0]!(0);
  assert.equal(await first, 0);
  void ask(box);
  assert.equal(shown.length, 2);
});

test('no box without a window goes to Electron directly: on macOS it holds the main process until it is answered', () => {
  const root = join(import.meta.dirname, '../src/main');
  const direct = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    .flatMap((f) => readFileSync(join(root, f), 'utf8').split('\n').filter((l) => /showMessageBox(Sync)?\((?!mainWindow\.window, )/.test(l) && !l.includes('= messageBoxes(')).map((l) => `${f}: ${l.trim()}`));
  assert.deepEqual(direct, []);
});
