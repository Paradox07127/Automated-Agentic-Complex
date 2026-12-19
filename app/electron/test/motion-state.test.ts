// A fake renderer's `motion_state` lines reach agentd's `POST /behavior/motion_state`
// unchanged, in one order with the receipts, within the per-second limit they share.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { type BodyAction, type BodyState, decodeLine } from '../src/common/c3.ts';
import { agentdForwarding, BODY_STATE_RETRY_MS, MAX_FORWARD_QUEUE } from '../src/main/agentd/forward.ts';
import type { ErrorInput } from '../src/common/error-record.ts';
import { HostLink, LINK_LIMITS, type LinkOptions } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const PENDING = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples/pending');
const lines = (file: string) => readFileSync(join(PENDING, file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => decodeLine(l)!);
const strip = ({ v: _v, type: _type, ...body }: Record<string, unknown>) => body;

/** A link forwarding to a fake agentd that records each POST; `capabilities` are her hello's. */
async function linked(capabilities: string[], run: (a: FakeAvatar, posted: [string, unknown][], log: string[]) => Promise<void>,
  extra: Partial<LinkOptions> = {}) {
  const posted: [string, unknown][] = [], log: string[] = [];
  const forwarding = agentdForwarding({ epoch: 1, log: (l) => log.push(l), post: async (path, body) => {
    posted.push([path, body]);
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  const dir = mkdtempSync(join(tmpdir(), 'c3-ms-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => log.push(l),
    onBehaviorReceipt: forwarding.onBehaviorReceipt, onMotionState: forwarding.onMotionState, onBodyState: forwarding.onBodyState,
    onBodyAction: forwarding.onBodyAction, ...extra });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities });
    assert.ok(await until(2, () => link.hello?.pid === 99));
    await run(a, posted, log);
  } finally {
    a.close();
    link.stop();
    forwarding.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('motion_state lines reach POST /behavior/motion_state unchanged and in order with receipts', async () => {
  const valid = lines('avatar-to-companion-motion-state.ndjson').filter((m) => m.type === 'motion_state');
  const receipt = { type: 'behavior_receipt', behavior_id: 'b-1763700000-1', phase: 'running', reason: null, at_ms: 1, turn_generation: 0 };
  await linked(['behavior_receipt'], async (a, posted, log) => {
    a.send(receipt);
    for (const m of valid) a.send(m);
    const expected: [string, unknown][] = [['/behavior/receipts', strip(receipt)], ...valid.map((m): [string, unknown] => ['/behavior/motion_state', strip(m)])];
    assert.ok(await until(2, () => posted.length >= expected.length), log.join(' | '));
    await sleep(100);
    assert.deepEqual(posted, expected);
  });
});

test('body_state and body_action lines reach their routes unchanged and in order with receipts', async () => {
  const sent = readFileSync(join(PENDING, '../avatar-to-companion-v29.ndjson'), 'utf8').split('\n').filter((l) => l.trim() !== '')
    .map((l) => decodeLine(l)!).filter((m) => m.type !== 'hello');
  const route: Record<string, string> = { behavior_receipt: '/behavior/receipts', body_state: '/behavior/body_state', body_action: '/behavior/body_action' };
  assert.deepEqual(new Set(sent.map((m) => m.type)), new Set(Object.keys(route)));
  await linked(['behavior_receipt'], async (a, posted, log) => {
    // In two halves a second apart: the example has more lines than the per-second limit.
    const half = Math.ceil(sent.length / 2);
    for (const m of sent.slice(0, half)) a.send(m);
    assert.ok(await until(2, () => posted.length >= half), log.join(' | '));
    await sleep(1050);
    for (const m of sent.slice(half)) a.send(m);
    assert.ok(await until(2, () => posted.length >= sent.length), log.join(' | '));
    await sleep(100);
    assert.deepEqual(posted, sent.map((m) => [route[m.type], strip(m)]));
    assert.deepEqual(log.filter((l) => l.includes('forward')), []);
  });
});

test('body_state and body_action are not forwarded when her hello does not list behavior_receipt', async () => {
  const state: BodyState = { rev: 1, at_ms: 1, holder: null, blocks: [],
    places: { floor_seat: true, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } };
  const action: BodyAction = { at_ms: 1, kind: 'turn', phase: 'started', behavior_id: null, window_id: null, reason: null, from_x: null, to_x: null };
  await linked([], async (a, posted, log) => {
    a.send({ type: 'body_state', ...state });
    a.send({ type: 'body_action', ...action });
    assert.ok(await until(2, () => log.includes('rejected type=body_action why=capability')), log.join(' | '));
    assert.ok(log.includes('rejected type=body_state why=capability'), log.join(' | '));
    assert.deepEqual(posted, []);
  });
});

test('a motion_state dropped again and again is one log line per connection a minute, and each an error record', async () => {
  const [state] = lines('avatar-to-companion-motion-state.ndjson').filter((m) => m.type === 'motion_state');
  const records: ErrorInput[] = [];
  await linked([], async (a, posted, log) => {
    for (let i = 0; i < 30; i += 1) a.send(state!);
    assert.ok(await until(2, () => records.length === 30), log.join(' | '));
    assert.deepEqual(log.filter((l) => l.startsWith('rejected type=motion_state')), ['rejected type=motion_state why=capability']);
    assert.deepEqual(records[0], { component: 'renderer-link', code: 'host_message_rejected', message: 'type=motion_state why=capability' });
    assert.deepEqual(posted, []);
  }, { recordError: (r) => records.push(r) });
});

test('motion_state is not forwarded when her hello does not list behavior_receipt', async () => {
  const [state] = lines('avatar-to-companion-motion-state.ndjson').filter((m) => m.type === 'motion_state');
  await linked([], async (a, posted, log) => {
    a.send(state!);
    assert.ok(await until(2, () => log.includes('rejected type=motion_state why=capability')), log.join(' | '));
    assert.deepEqual(posted, []);
  });
});

test('over the per-second limit shared with receipts the extra motion_state is dropped; a terminal receipt still goes', async () => {
  const [state] = lines('avatar-to-companion-motion-state.ndjson').filter((m) => m.type === 'motion_state');
  const receipt = { type: 'behavior_receipt', behavior_id: 'b-1', phase: 'running', reason: null, at_ms: 1, turn_generation: 0 };
  await linked(['behavior_receipt'], async (a, posted, log) => {
    a.send(receipt);
    for (let i = 1; i < LINK_LIMITS.receiptRate; i += 1) a.send(state!);
    a.send({ ...state!, phase: 'ended' });
    a.send({ ...receipt, phase: 'completed' });
    assert.ok(await until(2, () => posted.length >= LINK_LIMITS.receiptRate + 1), log.join(' | '));
    await sleep(100);
    assert.equal(posted.length, LINK_LIMITS.receiptRate + 1);
    assert.equal(posted.filter(([p]) => p === '/behavior/motion_state').length, LINK_LIMITS.receiptRate - 1);
    assert.deepEqual(posted.at(-1), ['/behavior/receipts', strip({ ...receipt, phase: 'completed' })]);
  });
});

test('body_state has its own per-second limit: a burst of receipts and motion_state does not drop it', async () => {
  const [state] = lines('avatar-to-companion-motion-state.ndjson').filter((m) => m.type === 'motion_state');
  const body: BodyState = { rev: 1, at_ms: 1, holder: null, blocks: [],
    places: { floor_seat: true, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } };
  await linked(['behavior_receipt'], async (a, posted, log) => {
    for (let i = 0; i < LINK_LIMITS.receiptRate; i += 1) a.send(state!);
    a.send({ type: 'body_state', ...body });
    assert.ok(await until(2, () => posted.some(([p]) => p === '/behavior/body_state')), log.join(' | '));
    for (let i = 0; i < LINK_LIMITS.receiptRate; i += 1) a.send({ type: 'body_state', ...body, rev: i + 2 });
    assert.ok(await until(2, () => log.includes('rejected type=body_state why=rate')), log.join(' | '));
    await sleep(100);
    assert.equal(posted.filter(([p]) => p === '/behavior/body_state').length, LINK_LIMITS.receiptRate);
  });
});

test('forwarding keeps a receipt and a motion_state in one queue', async () => {
  const posts: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path, body) => {
    posts.push(`${path} ${(body as { behavior_id: string }).behavior_id}`);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/motion_state' ? 500 : 200, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running' });
    fw.onMotionState({ behavior_id: 'b1', origin: 'agent', phase: 'started' });
    await sleep(20);
    assert.deepEqual(posts, ['/behavior/receipts b1']);
    release!();
    assert.ok(await until(1, () => posts.length === 2));
    assert.deepEqual(posts, ['/behavior/receipts b1', '/behavior/motion_state b1']);
  } finally {
    fw.stop();
  }
});

test('forwarding keeps body_state and body_action in the receipts\' queue and logs a refused one', async () => {
  const posts: string[] = [], logged: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, log: (l) => logged.push(l), post: async (path) => {
    posts.push(path);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/body_action' ? 400 : path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running' });
    fw.onBodyState({ rev: 4, at_ms: 1, holder: 'walk', blocks: [],
      places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } });
    fw.onBodyAction({ at_ms: 2, kind: 'walk', phase: 'ended', behavior_id: 'b1', window_id: null, reason: null, from_x: 1, to_x: 2 });
    await sleep(20);
    assert.deepEqual(posts, ['/behavior/receipts']);
    release!();
    assert.ok(await until(1, () => posts.length === 3));
    assert.deepEqual(posts, ['/behavior/receipts', '/behavior/body_state', '/behavior/body_action']);
    assert.ok(await until(1, () => logged.length === 1));
    assert.deepEqual(logged, ['body_action forward kind=walk phase=ended status=400']);
  } finally {
    fw.stop();
  }
});

test('her latest body_state goes to agentd again once her capabilities arrive there, until the renderer link is lost', async () => {
  const posts: unknown[] = [];
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path, body) => {
    if (path === '/behavior/body_state') posts.push(body);
    return { status: 204, body: null };
  } });
  const state: BodyState = { rev: 7, at_ms: 1, holder: 'drag', blocks: [],
    places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } };
  try {
    fw.bodyStateAgain();
    fw.onBodyState(state);
    fw.bodyStateAgain();
    assert.ok(await until(1, () => posts.length === 2));
    assert.deepEqual(posts, [state, state]);
    fw.linkLost();
    fw.bodyStateAgain();
    await sleep(20);
    assert.equal(posts.length, 2);
  } finally {
    fw.stop();
  }
});

test('body_states wait for agentd to run; her latest goes once her capabilities arrive there', async () => {
  const posts: unknown[] = [];
  let running = false;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, agentdRunning: () => running, post: async (path, body) => {
    if (path === '/behavior/body_state') posts.push(body);
    return { status: 204, body: null };
  } });
  const state = (rev: number): BodyState => ({ rev, at_ms: rev, holder: null, blocks: [],
    places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } });
  try {
    fw.onBodyState(state(1));
    fw.onBodyState(state(2));
    await sleep(20);
    assert.deepEqual(posts, []);
    running = true;
    fw.bodyStateAgain();
    assert.ok(await until(1, () => posts.length === 1));
    await sleep(20);
    assert.deepEqual(posts, [state(2)]);
  } finally {
    fw.stop();
  }
});

test('a body_state still waiting in the queue when the renderer link is lost is not posted', async () => {
  const posts: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path) => {
    posts.push(path);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running' });
    fw.onBodyState({ rev: 7, at_ms: 1, holder: 'drag', blocks: [],
      places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } });
    assert.ok(await until(1, () => release !== null));
    fw.linkLost();
    release!();
    await sleep(20);
    assert.deepEqual(posts, ['/behavior/receipts']);
  } finally {
    fw.stop();
  }
});

test('a body_action still waiting in the queue when the renderer link is lost is not posted', async () => {
  const posts: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path) => {
    posts.push(path);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running' });
    fw.onBodyAction({ at_ms: 2, kind: 'walk', phase: 'ended', behavior_id: 'b1', window_id: null, reason: null, from_x: 1, to_x: 2 });
    assert.ok(await until(1, () => release !== null));
    fw.linkLost();
    release!();
    await sleep(20);
    assert.deepEqual(posts, ['/behavior/receipts']);
  } finally {
    fw.stop();
  }
});

test('a body_state that did not reach agentd goes once more while it is her latest; a second miss waits for her capabilities', async () => {
  const statuses = [0, 0, 0, 204], posts: unknown[] = [], waits: number[] = [];
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path, body) => {
    if (path === '/behavior/body_state') posts.push(body);
    return { status: statuses.shift() ?? 204, body: null };
  }, wait: async (ms) => { waits.push(ms); } });
  const state: BodyState = { rev: 1, at_ms: 1, holder: null, blocks: [],
    places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } };
  try {
    fw.onBodyState(state);
    assert.ok(await until(1, () => posts.length === 2));
    await sleep(20);
    assert.deepEqual([posts.length, waits], [2, [BODY_STATE_RETRY_MS]]);
    // her capabilities arriving start it again, with one more try after a miss
    fw.bodyStateAgain();
    assert.ok(await until(1, () => posts.length === 4));
    await sleep(20);
    assert.deepEqual([posts, waits.length], [[state, state, state, state], 2]);
  } finally {
    fw.stop();
  }
});

test('a body_state agentd refused is posted again while it is her latest', async () => {
  const statuses = [503, 503, 204], posts: unknown[] = [], waits: number[] = [];
  let resume: (() => void) | null = null, hold = false;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path, body) => {
    if (path === '/behavior/body_state') posts.push(body);
    return { status: statuses.shift() ?? 204, body: null };
  }, wait: async (ms) => {
    waits.push(ms);
    if (hold) await new Promise<void>((r) => { resume = r; });
  } });
  const state = (rev: number, holder: BodyState['holder']): BodyState => ({ rev, at_ms: rev, holder, blocks: [],
    places: { floor_seat: false, window_tops: [], edges: [], walk: { left_pt: 0, right_pt: 100, free_left: 0, free_right: 0 } } });
  try {
    fw.onBodyState(state(1, null));
    assert.ok(await until(1, () => posts.length === 3));
    await sleep(20);
    assert.deepEqual(posts, [state(1, null), state(1, null), state(1, null)]);
    assert.equal(waits.length, 2);
    // a newer one replaces a refused one
    statuses.push(503);
    fw.onBodyState(state(2, 'drag'));
    fw.onBodyState(state(3, null));
    await sleep(20);
    assert.deepEqual(posts.slice(3), [state(2, 'drag'), state(3, null)]);
    // a lost link ends it
    statuses.push(503);
    hold = true;
    fw.onBodyState(state(4, 'drag'));
    assert.ok(await until(1, () => resume !== null));
    fw.linkLost();
    resume!();
    await sleep(20);
    assert.deepEqual(posts.slice(5), [state(4, 'drag')]);
  } finally {
    fw.stop();
  }
});

test('forwarding caps its pending queue, dropping oldest non-critical state updates before receipts, and stop clears queued work', async () => {
  const posted: { path: string; body: unknown }[] = [];
  let releaseFirst: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, log: () => {}, post: async (path, body) => {
    posted.push({ path, body });
    if (posted.length === 1) await new Promise<void>((r) => { releaseFirst = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'first', phase: 'running' });
    assert.ok(await until(1, () => releaseFirst !== null));
    // Flood beyond MAX_FORWARD_QUEUE with non-critical motion_state updates and one critical receipt.
    fw.onBehaviorReceipt({ behavior_id: 'keep-me', phase: 'completed' });
    for (let i = 0; i < MAX_FORWARD_QUEUE + 50; i += 1) {
      fw.onMotionState({ behavior_id: `m-${i}`, phase: 'tick' });
    }
    releaseFirst!();
    assert.ok(await until(2, () => posted.length === 1 + MAX_FORWARD_QUEUE));
    await sleep(20);
    assert.equal(posted.length, 1 + MAX_FORWARD_QUEUE);
    assert.ok(posted.some((p) => p.path === '/behavior/receipts' && (p.body as { behavior_id: string }).behavior_id === 'keep-me'),
      'critical receipt survives non-critical state flood');
    const motionIds = posted.filter((p) => p.path === '/behavior/motion_state').map((p) => (p.body as { behavior_id: string }).behavior_id);
    assert.equal(motionIds[0], 'm-51', 'oldest non-critical state updates were dropped');
    assert.equal(motionIds.at(-1), `m-${MAX_FORWARD_QUEUE + 49}`);
  } finally {
    fw.stop();
  }

  // stop() drops queued items and prevents subsequent posts.
  const afterStop: string[] = [];
  let releaseStop: (() => void) | null = null;
  const fw2 = agentdForwarding({ epoch: 1, log: () => {}, post: async (path) => {
    afterStop.push(path);
    if (afterStop.length === 1) await new Promise<void>((r) => { releaseStop = r; });
    return { status: 200, body: null };
  } });
  fw2.onBehaviorReceipt({ behavior_id: 'a', phase: 'running' });
  assert.ok(await until(1, () => releaseStop !== null));
  fw2.onBehaviorReceipt({ behavior_id: 'b', phase: 'running' });
  fw2.onMotionState({ behavior_id: 'c', phase: 'started' });
  fw2.stop();
  fw2.onBehaviorReceipt({ behavior_id: 'd', phase: 'running' });
  releaseStop!();
  await sleep(20);
  assert.deepEqual(afterStop, ['/behavior/receipts']);
});
