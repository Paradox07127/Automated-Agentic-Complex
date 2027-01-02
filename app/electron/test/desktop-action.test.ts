import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionPlayed } from '../src/common/c3.ts';
import { desktopAction, DesktopPlay, dictation } from '../src/common/desktop-action.ts';
import type { Heard } from '../src/common/push-to-talk.ts';

test('DesktopPlay: a play from its `started` until a final receipt of it or the lost link, whoever sent it; 停止 stops that play', () => {
  const p = new DesktopPlay(), sent: unknown[] = [];
  const played = (play_id: string, id: string, phase: ActionPlayed['phase']) => p.played({ v: 1, type: 'action_played', play_id, id, phase, reason: null });
  assert.equal(p.id, null);
  assert.equal(played('a', 'mmd_lamb', 'started'), true);
  assert.equal(p.id, 'mmd_lamb');
  // The next item of a list: the old one ends, the new one starts.
  assert.equal(played('a', 'mmd_lamb', 'completed'), true);
  assert.equal(p.id, null);
  assert.equal(played('b', 'mmd_jile', 'started'), true);
  assert.equal(played('old', 'wave', 'interrupted'), false);
  assert.equal(p.id, 'mmd_jile');
  p.stop((m) => sent.push(m) > 0, ['actions']);
  assert.deepEqual(sent, [{ v: 1, type: 'stop_action', play_id: 'b' }]);
  assert.throws(() => p.stop(() => true, []), { code: 'failed', detail: '当前版本角色暂不支持停止动作' });
  assert.throws(() => p.stop(() => false, ['actions']), { code: 'failed', detail: '当前版本角色暂不支持停止动作' });
  assert.equal(p.lost(), true);
  assert.equal(p.lost(), false);
  assert.equal(p.id, null);
  // Nothing plays: nothing to stop.
  p.stop(() => assert.fail('sent'), []);
});

test('the words of a dictation reach its box, and a take without words says why', async () => {
  let heard: Heard = { text: '明天开会' };
  const run = dictation(async () => heard);
  assert.equal(await run(['down'], null), '明天开会');
  heard = { why: '没听清' };
  await assert.rejects(async () => run(['down'], null), { code: 'declined', detail: '没听清' });
});

test('adjustCamera rejects when the camera overlay cannot open', async () => {
  let opens = false;
  const run = desktopAction({
    look: () => {}, setHidden: () => {}, resetPosition: () => {}, quit: () => {}, quickInput: () => {},
    resetBoxes: () => {}, openStack: () => {}, openUnread: () => {}, photo: () => {},
    adjustCamera: () => opens,
  });
  await assert.rejects(async () => run(['adjustCamera'], null), { code: 'failed', detail: '角色画面尚未连接' });
  opens = true;
  assert.equal(await run(['adjustCamera'], null), null);
});
