// The user's play from the character page comes first: the link tells agentd to give her body up before `play_action`,
// asks again while the renderer answers `busy` (her sit, walk or hold is ending), and gives the body back once the play
// is over or did not start. A user `motion_state` reaches agentd, whose stand-down ends with it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type C3Message } from '../src/common/c3.ts';
import { agentdForwarding } from '../src/main/agentd/forward.ts';
import { HostLink, LINK_TIMING } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { until } from './wait.ts';

/** A link forwarding to a fake agentd that records each POST; the fake avatar answers each `play_action` with `answer`.
 *  `waitsOut` the busy window shortens it to 100 ms (WAIT_OUT_SCALE). */
async function linked(answer: (m: C3Message, n: number) => Record<string, unknown>[],
  run: (link: HostLink, a: FakeAvatar, posted: [string, unknown][]) => Promise<void>, waitsOut?: string) {
  const posted: [string, unknown][] = [], log: string[] = [];
  const forwarding = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: (l) => log.push(l), post: async (path, body) => {
    posted.push([path, body]);
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  const dir = mkdtempSync(join(tmpdir(), 'c3-up-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => log.push(l), timeScale: waitsOut === undefined ? 1 : WAIT_OUT_SCALE,
    onBehaviorReceipt: forwarding.onBehaviorReceipt, onMotionState: forwarding.onMotionState, onUserPlay: forwarding.onUserPlay });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link, { waitsOut });
  let plays = 0;
  a.onReceive = () => {
    for (const m of a.got.filter((x) => x.type === 'play_action').slice(plays)) {
      plays += 1;
      for (const reply of answer(m, plays)) a.send({ type: 'action_played', play_id: m.play_id, id: m.id, reason: null, ...reply });
    }
  };
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['actions', 'action_loop', 'behavior_receipt'] });
    assert.ok(await until(2, () => link.hello?.pid === 99));
    await run(link, a, posted);
  } finally {
    a.close();
    link.stop();
    forwarding.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
const userPlays = (posted: [string, unknown][]) => posted.filter(([p]) => p === '/behavior/user_play').map(([, b]) => b);

test('a play the renderer answers busy while her sit gives way plays once her body is free, and gives it back at its end', async () => {
  await linked((_m, n) => (n < 3 ? [{ phase: 'rejected', reason: 'busy' }] : [{ phase: 'started' }]), async (link, a, posted) => {
    await link.playAction('aster', 'wave', 1, false);
    assert.equal(a.got.filter((m) => m.type === 'play_action').length, 3);
    assert.deepEqual(userPlays(posted), [{ playing: true }], 'agentd gives her body up before the first play_action');
    const last = a.last('play_action')!;
    a.send({ type: 'action_played', play_id: last.play_id, id: 'wave', phase: 'completed', reason: null });
    assert.ok(await until(2, () => userPlays(posted).length === 2));
    assert.deepEqual(userPlays(posted), [{ playing: true }, { playing: false }]);
  });
});

test('a stop while a play waits out busy ends the wait: nothing more is sent and her body is given back', async () => {
  await linked(() => [{ phase: 'rejected', reason: 'busy' }], async (link, a, posted) => {
    let waiting: string | null = null;
    // Runs once the busy answer has been taken and the wait has begun, long before its retry.
    const off = link.on((e) => {
      if (e.kind !== 'message' || e.message.type !== 'action_played') return;
      off();
      setImmediate(() => {
        waiting = link.livePlays[0]?.id ?? null;
        link.stopAction();
      });
    });
    await assert.rejects(link.playAction('aster', 'mmd_dance', 1, true), { code: 'stopped' });
    assert.equal(waiting, 'mmd_dance', 'stopDances sees the dance that waits');
    assert.equal(link.playingAction, null);
    await new Promise((r) => setTimeout(r, LINK_TIMING.playRetry * 2000));
    assert.equal(a.got.filter((m) => m.type === 'play_action').length, 1);
    assert.equal(a.last('stop_action'), undefined);
    assert.ok(await until(2, () => userPlays(posted).length === 2));
    assert.deepEqual(userPlays(posted), [{ playing: true }, { playing: false }]);
  });
});

test('a rejected play leaves the one she plays to stop; a play that starts replaces it, and one she ended is not kept', async () => {
  const answers: Record<string, Record<string, unknown>[]> = { mmd_dance: [{ phase: 'started' }], wave: [{ phase: 'rejected', reason: 'not_playable' }],
    nod: [{ phase: 'rejected', reason: 'missing' }], bow: [{ phase: 'started' }] };
  await linked((m) => answers[m.id as string] ?? [], async (link, a, posted) => {
    await link.playAction('aster', 'mmd_dance', 1, true);
    const dance = a.last('play_action')!.play_id;
    await assert.rejects(link.playAction('aster', 'wave', 1, false), { code: 'not_playable' });
    assert.equal(link.playingAction, 'mmd_dance');
    await assert.rejects(link.playAction('aster', 'nod', 1, false), { code: 'missing' });
    assert.equal(link.playingAction, 'mmd_dance');
    link.stopAction();
    assert.ok(await until(2, () => a.last('stop_action')?.play_id === dance));
    assert.ok(!userPlays(posted).some((b) => (b as { playing: boolean }).playing === false), 'her body stays given up while the dance plays');

    await link.playAction('aster', 'bow', 1, true);
    const bow = a.last('play_action')!.play_id;
    a.send({ type: 'action_played', play_id: dance, id: 'mmd_dance', phase: 'interrupted', reason: 'superseded' });
    assert.equal(link.playingAction, 'bow');
    link.stopAction();
    assert.ok(await until(2, () => a.last('stop_action')?.play_id === bow));

    // The renderer ends the bow before it refuses the next play.
    answers.sit = [{ play_id: bow, id: 'bow', phase: 'interrupted', reason: 'superseded' }, { phase: 'rejected', reason: 'not_playable' }];
    await assert.rejects(link.playAction('aster', 'sit', 1, false), { code: 'not_playable' });
    assert.equal(link.playingAction, null);
    assert.ok(await until(2, () => (userPlays(posted).at(-1) as { playing?: boolean }).playing === false));
  });
});

const playActions = (a: FakeAvatar) => a.got.filter((m) => m.type === 'play_action');

test('a play waiting out busy is given up, not sent again, once the user picks another', async () => {
  await linked((_m, n) => (n === 1 ? [{ phase: 'rejected', reason: 'busy' }] : [{ phase: 'started' }]), async (link, a) => {
    let wave: Promise<void> | null = null;
    // Picked once the busy answer has been taken, long before its retry.
    const off = link.on((e) => {
      if (e.kind !== 'message' || e.message.type !== 'action_played') return;
      off();
      setImmediate(() => { wave = link.playAction('aster', 'wave', 1, false); });
    });
    const dance = link.playAction('aster', 'mmd_a', 1, true).then(() => 'played', (e: { code?: string }) => e.code);
    assert.ok(await until(2, () => wave !== null));
    await wave;
    await new Promise((r) => setTimeout(r, LINK_TIMING.playRetry * 2000));
    assert.deepEqual(playActions(a).map((m) => m.id), ['mmd_a', 'wave']);
    assert.equal(link.playingAction, 'wave');
    assert.equal(await dance, 'busy');
  });
});

test('a stop before a replacement is answered gives it up and leaves the loop she still plays to stop', async () => {
  await linked((m) => (m.id === 'loop_a' ? [{ phase: 'started' }] : []), async (link, a, posted) => {
    await link.playAction('aster', 'loop_a', 1, true);
    const loop = a.last('play_action')!.play_id;
    const wave = link.playAction('aster', 'wave', 1, false);
    assert.ok(await until(2, () => a.last('play_action')?.id === 'wave'));
    link.stopAction();
    await assert.rejects(wave, { code: 'stopped' });
    assert.equal(link.playingAction, 'loop_a');
    assert.equal(a.last('stop_action'), undefined);
    link.stopAction();
    assert.ok(await until(2, () => a.last('stop_action')?.play_id === loop));
    assert.ok(await until(2, () => userPlays(posted).length >= 2));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(userPlays(posted), [{ playing: true }, { playing: true }], 'her body stays given up while the loop plays');
  });
});

test('of two plays asked before any answer, the first that starts stays to stop when the second is refused', async () => {
  await linked(() => [], async (link, a, posted) => {
    const first = link.playAction('aster', 'mmd_a', 1, true);
    const second = link.playAction('aster', 'wave', 1, false);
    assert.ok(await until(2, () => playActions(a).length === 2));
    const [dance, wave] = playActions(a).map((m) => m.play_id);
    a.send({ type: 'action_played', play_id: dance, id: 'mmd_a', phase: 'started', reason: null });
    await first;
    a.send({ type: 'action_played', play_id: wave, id: 'wave', phase: 'rejected', reason: 'missing' });
    await assert.rejects(second, { code: 'missing' });
    assert.equal(link.playingAction, 'mmd_a');
    link.stopAction();
    assert.ok(await until(2, () => a.last('stop_action')?.play_id === dance));
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!userPlays(posted).some((b) => (b as { playing: boolean }).playing === false), 'her body stays given up while the dance plays');
  });
});

test('a play still busy when the wait is over is refused busy and gives her body back; a hard refusal is not asked again', async () => {
  await linked((m) => [{ phase: 'rejected', reason: m.id === 'wave' ? 'busy' : 'not_playable' }], async (link, a, posted) => {
    await assert.rejects(link.playAction('aster', 'wave', 1, false), { code: 'busy' });
    assert.ok(a.got.filter((m) => m.type === 'play_action').length > 1);
    assert.deepEqual(userPlays(posted), [{ playing: true }, { playing: false }]);
    const before = a.got.length;
    await assert.rejects(link.playAction('aster', 'dance', 1, false), { code: 'not_playable' });
    assert.equal(a.got.slice(before).filter((m) => m.type === 'play_action').length, 1);
    assert.ok(await until(2, () => userPlays(posted).length === 4));
    assert.deepEqual(userPlays(posted).slice(2), [{ playing: true }, { playing: false }]);
  }, "play_action's busy window");
});
