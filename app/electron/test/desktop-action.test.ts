// Main-window talk and collaboration, rejected changes, double clicks and playback receipts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import type { ActionPlayed } from '../src/common/c3.ts';
import { desktopAction, DesktopPlay, mainDesktopAction, RitualTap, type DesktopActionPorts } from '../src/common/desktop-action.ts';

function setup(pauseFails = false, ritual: string | null = null) {
  const calls: unknown[][] = [];
  const ports: DesktopActionPorts = {
    look: () => calls.push(['look']),
    setHidden: (h) => calls.push(['setHidden', h]),
    pauseObservation: async () => {
      calls.push(['pauseObservation']);
      if (pauseFails) throw new BridgeFailure('failed', 'HTTP 503');
    },
    resumeObservation: async () => {
      calls.push(['resumeObservation']);
      if (pauseFails) throw new BridgeFailure('failed', 'HTTP 409');
    },
    resetPosition: () => calls.push(['resetPosition']),
    quit: () => calls.push(['quit']),
    quickInput: (scope) => calls.push(['quickInput', scope]),
    resetBoxes: () => calls.push(['resetBoxes']),
    clickThroughAll: () => calls.push(['clickThroughAll']),
    gift: async () => { calls.push(['gift']); },
    freeRoam: async () => { calls.push(['freeRoam']); },
    framing: async () => { calls.push(['framing']); },
    adjustCamera: () => calls.push(['adjustCamera']),
    openStack: () => calls.push(['openStack']),
    openUnread: () => calls.push(['openUnread']),
    resize: () => calls.push(['resize']),
    photo: () => calls.push(['photo']),
    talk: (phase) => calls.push(['talk', phase]),
    stopPlay: () => calls.push(['stopPlay']),
    pose: async (id) => { calls.push(['pose', id]); },
    claimRitual: async () => {
      calls.push(['claimRitual']);
      return ritual;
    },
  };
  return { calls, ports, run: desktopAction(ports) };
}

async function failure(p: unknown): Promise<{ code: string; detail: string }> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BridgeFailure);
    return { code: e.code, detail: e.detail };
  }
  assert.fail('did not throw');
}

test("the main window sends only talk start or stop to the talk port", async () => {
  const calls: string[] = [];
  let why: string | null = null;
  const run = mainDesktopAction(async (phase) => {
    calls.push(phase);
    return why;
  });
  assert.equal(await run(['talk', 'start'], null), null);
  assert.equal(await run(['talk', 'stop'], null), null);
  why = '按住时长不足 0.3 秒';
  assert.deepEqual(await failure(run(['talk', 'stop'], null)), { code: 'declined', detail: '按住时长不足 0.3 秒' }, 'why nothing was sent');
  calls.pop();
  assert.deepEqual(await failure(run(['talk', 'hold'], null)), { code: 'invalid_args', detail: 'talk 的参数应是 start 或 stop' });
  assert.deepEqual(await failure(run(['look'], null)), { code: 'not_implemented', detail: 'desktop.action look' });
  assert.deepEqual(await failure(mainDesktopAction(undefined)(['talk', 'start'], null)), { code: 'not_implemented', detail: 'desktop.action talk' });
  assert.deepEqual(calls, ['start', 'stop']);
});

test("the main window's collaborate starts with the page's rate and transfer or stops, and takes nothing else", async () => {
  const starts: unknown[] = [];
  const run = mainDesktopAction(undefined, async (op, options) => { starts.push(options ? [op, options] : op); });
  assert.equal(await run(['collaborate', '{"fps":30,"video":false}'], null), null);
  assert.equal(await run(['collaborate', 'stop'], null), null);
  for (const arg of [undefined, 'start', 'focus', '{"fps":24,"video":false}', '{"fps":30,"video":"yes"}', '{"fps":30}']) {
    assert.deepEqual(await failure(run(['collaborate', arg], null)), { code: 'invalid_args', detail: '{"fps": 30 | 60, "video": boolean}' }, String(arg));
  }
  assert.deepEqual(await failure(mainDesktopAction(undefined)(['collaborate', '{"fps":30,"video":false}'], null)),
    { code: 'not_implemented', detail: 'desktop.action collaborate' });
  assert.deepEqual(starts, [['start', { fps: 30, video: false }], 'stop']);
});

test('a free roam that was not saved fails the action, after the save ends', async () => {
  const saved: string[] = [];
  const run = desktopAction({ ...setup().ports, freeRoam: async () => {
    await new Promise((r) => setImmediate(r));
    saved.push('done');
    throw new BridgeFailure('failed', '自由活动未保存：config.json 读不了，没有保存');
  } });
  assert.deepEqual(await failure(run(['freeRoam'], null)), { code: 'failed', detail: '自由活动未保存：config.json 读不了，没有保存' });
  assert.deepEqual(saved, ['done']);
});

test('RitualTap: a double click takes back its first half', () => {
  const t = new RitualTap();
  t.click(100);
  t.doubleClick();
  assert.equal(t.settled(102), null);
  t.click(110);
  assert.deepEqual(t.settled(110.8), { kind: 'ask', count: 1 });
});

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
  p.stop((m) => sent.push(m) > 0, ['actions', 'action_loop']);
  assert.deepEqual(sent, [{ v: 1, type: 'stop_action', play_id: 'b' }]);
  assert.throws(() => p.stop(() => true, ['actions']), { message: '当前版本角色暂不支持停止动作' });
  assert.throws(() => p.stop(() => false, ['action_loop']), { message: '当前版本角色暂不支持停止动作' });
  assert.equal(p.lost(), true);
  assert.equal(p.lost(), false);
  assert.equal(p.id, null);
  // Nothing plays: nothing to stop.
  p.stop(() => assert.fail('sent'), []);
});
