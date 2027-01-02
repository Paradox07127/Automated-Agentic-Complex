// What the renderer reports of her body goes through the link to agentd unchanged and in order.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mock, test } from 'node:test';
import { agentdForwarding } from '../src/main/agentd/forward.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { settle, until } from './wait.ts';

const PROTOCOL = resolve(import.meta.dirname, '../../../protocol');
type Message = Record<string, unknown>;
const characters = () => ({ shown: 'aster', agentd: 'aster' });

async function linked(run: (a: FakeAvatar, posted: [string, unknown][]) => Promise<void>): Promise<void> {
  const posted: [string, unknown][] = [];
  const { stop, onBehaviorReceipt, onBodyState, onBodyAction, onActionPlayed, onGarments } = agentdForwarding({ characters, agentdRunning: () => true, log: () => {}, post: async (path, body) => {
    posted.push([path, body]);
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  const dir = mkdtempSync(join(tmpdir(), 'c1-r-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, onBehaviorReceipt, onBodyState, onBodyAction, onActionPlayed, onGarments });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: [] });
    assert.ok(await until(2, () => link.connected));
    await run(a, posted);
  } finally {
    a.close();
    link.stop();
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('every receipt in the C1 fixtures reaches agentd unchanged; the link drop makes the closing connection_lost one', async () => {
  const folder = join(PROTOCOL, 'C1-agent-events/fixtures');
  for (const name of readdirSync(folder).filter((f) => f.endsWith('.json'))) {
    const fixture = JSON.parse(readFileSync(join(folder, name), 'utf8')) as { messages: Message[] };
    const receipts = fixture.messages.filter((m) => m.event === 'receipt').map(({ event: _event, ...r }) => r);
    const last = receipts.at(-1), lost = last?.phase === 'cancelled' && last.reason === 'connection_lost';
    await linked(async (a, posted) => {
      const sent = lost ? receipts.slice(0, -1) : receipts;
      for (const receipt of sent) a.send({ ...receipt, type: 'behavior_receipt' });
      assert.ok(await until(2, () => posted.length === sent.length), name);
      if (lost) {
        mock.timers.enable({ apis: ['Date'], now: last.at_ms as number });
        a.close();
        await until(2, () => posted.length === receipts.length);
        mock.timers.reset();
      }
      assert.deepEqual(posted, receipts.map((r) => ['/behavior/receipts', r]), name);
    });
  }
});

test('body_state and body_action lines reach their routes unchanged and in order with receipts', async () => {
  const route: Record<string, string> = { behavior_receipt: '/behavior/receipts', body_state: '/behavior/body_state', body_action: '/behavior/body_action' };
  // `linked` says hello itself.
  const sent = readFileSync(join(PROTOCOL, 'C3-host-ipc/examples/avatar-to-companion-v29.ndjson'), 'utf8').split('\n').filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Message).filter((m) => m.type !== 'hello'), routed = sent.filter((m) => (m.type as string) in route);
  await linked(async (a, posted) => {
    for (const m of sent) a.send(m);
    assert.ok(await until(2, () => posted.length >= routed.length));
    assert.deepEqual(posted, routed.map(({ v: _v, type, ...body }) => [route[type as string], body]));
  });
});

test('how long she has been sprayed reaches agentd in the order it was counted', async () => {
  const got: number[] = [];
  const first = Promise.withResolvers<void>();
  const f = agentdForwarding({ characters, agentdRunning: () => true, log: () => {}, post: async (_path, body) => {
    const { seconds } = body as { seconds: number };
    if (seconds === 10) await first.promise;
    got.push(seconds);
    return { status: 204, body: null };
  } });
  f.onSpray('spraying', 10);
  f.onSpray('spraying', 15);
  setTimeout(first.resolve, 20);
  assert.ok(await until(2, () => got.length === 2));
  assert.deepEqual(got, [10, 15]);
  f.stop();
});

test('a touch still waiting when another character takes her place counts for neither', async () => {
  const got: unknown[] = [], now = { shown: 'aster', agentd: 'aster' as string | null };
  let held = Promise.withResolvers<void>();
  const f = agentdForwarding({ characters: () => ({ ...now }), agentdRunning: () => true, log: () => {}, post: async (path, body) => {
    if (path !== '/interaction/record') await held.promise;
    else got.push([now.agentd, (body as { kind: string }).kind]);
    return { status: 204, body: null };
  } });
  /** What of `touches` is counted when `then` happens before agentd has answered the post before them. */
  const counted = async (touches: () => void, then: () => void) => {
    got.length = 0;
    held = Promise.withResolvers<void>();
    f.onUserPlay(true);
    await settle();
    touches();
    then();
    held.resolve();
    await settle();
    return [...got];
  };
  const touch = () => { f.onReaction('pat'); f.onDragBegin(); f.onSpray('splash', 0); };
  assert.deepEqual(await counted(touch, () => {}), [['aster', 'pat'], ['aster', 'drag'], ['aster', 'splash']]);
  assert.deepEqual(await counted(touch, () => f.linkLost()), [['aster', 'pat'], ['aster', 'drag'], ['aster', 'splash']], 'her renderer started again');
  assert.deepEqual(await counted(touch, () => { now.shown = 'si'; }), [], 'shown, and agentd is on its way to her');
  now.agentd = 'si';
  assert.deepEqual(await counted(touch, () => { now.agentd = 'aster'; }), [], 'agentd first, as one with no picture is switched to');
  now.agentd = null;
  assert.equal((await counted(touch, () => {})).length, 3, 'agentd has not said who it runs as');
  f.stop();
});

test('what is off her reaches agentd as her renderer told it, and nothing of another character does', async () => {
  const got: unknown[] = [], now = { shown: 'aster', agentd: 'aster' as string | null };
  let running = true;
  const f = agentdForwarding({ characters: () => ({ ...now }), agentdRunning: () => running, log: () => {}, post: async (path, body) => {
    got.push([path, body]);
    return { status: 204, body: null };
  } });
  const shoe = { id: 'left_leg_1', switch: 'shoes', limbs: ['left_leg' as const] };
  const off = { character: 'aster', appearance: 'mod_a', changes: [{ what: 'off' as const, by: 'hand' as const, garment: shoe }], held: null, off: [{ garment: shoe, floor: true }] };
  const taken = async () => { await settle(); return got.splice(0); };
  f.agentdCharacter('aster');
  f.onGarments(off);
  assert.deepEqual(await taken(), [['/interaction/garments', off]]);
  f.onGarments({ ...off, character: 'si' });
  assert.deepEqual(await taken(), [], 'neither shown nor the one agentd runs as');
  now.shown = 'si';
  f.onGarments({ ...off, character: 'si' });
  assert.deepEqual(await taken(), [], 'agentd is on its way to her');
  f.agentdCharacter(now.agentd = 'si');
  f.agentdCharacter('si');
  assert.deepEqual(await taken(), [['/interaction/garments', { ...off, character: 'si', changes: [] }]], 'once, and how it came to be is over');
  running = false;
  f.agentdReady();
  running = true;
  f.agentdCharacter('si');
  assert.equal((await taken()).length, 1, 'agentd started again');
  f.linkLost();
  assert.deepEqual(await taken(), [['/interaction/garments', { ...off, character: 'si', changes: [], off: [] }], ['/behavior/body_state', null]], 'her renderer is gone');
  f.stop();
});

test('a garments line of the character on screen reaches its route unchanged', async () => {
  await linked(async (a, posted) => {
    const line = { appearance: 'default', changes: [], held: null, off: [] };
    for (const character of ['birch', 'aster']) a.send({ type: 'garments', character, ...line });
    assert.ok(await until(2, () => posted.length > 0));
    assert.deepEqual(posted, [['/interaction/garments', { character: 'aster', ...line }]]);
  });
});

test('how a play of the user went on reaches agentd by its action and phase', async () => {
  await linked(async (a, posted) => {
    const phases = [['started', null], ['interrupted', 'stopped'], ['started', null], ['completed', null]];
    for (const [phase, reason] of phases) a.send({ type: 'action_played', play_id: 'e-1', id: 'mmd_dance', phase, reason });
    assert.ok(await until(2, () => posted.length === phases.length));
    assert.deepEqual(posted, phases.map(([phase]) => ['/behavior/action_played', { id: 'mmd_dance', phase }]));
  });
});

test('her capabilities go after the states she sent before, with the latest; a lost renderer\'s state goes nowhere and is taken back', async () => {
  const posted: unknown[] = [];
  let running = false;
  const f = agentdForwarding({ characters, agentdRunning: () => running, log: () => {}, post: async (_path, body) => {
    posted.push((body as { rev: number } | null)?.rev ?? null);
    return { status: 204, body: null };
  } });
  const state = (rev: number) => f.onBodyState({ rev, at_ms: rev, holder: null, blocks: [], places: { floor_seat: true, window_tops: [], walk: null } } as never);
  const put = () => f.withBodyState(async (s) => { posted.push(['put', s?.rev ?? null]); });
  state(1);
  await put();
  running = true;
  state(2);
  state(3);
  await put();
  state(4);
  f.linkLost();
  await put();
  assert.deepEqual(posted, [['put', 1], 2, 3, ['put', 3], null, ['put', null]]);
  f.stop();
});
