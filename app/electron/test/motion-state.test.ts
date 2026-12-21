// A fake renderer's `motion_state` lines reach agentd's `POST /behavior/motion_state`
// unchanged, in one order with the receipts, within the per-second limit they share.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { type BodyState, decodeLine } from '../src/common/c3.ts';
import { agentdForwarding, MAX_FORWARD_QUEUE } from '../src/main/agentd/forward.ts';
import { HostLink, LINK_LIMITS, type LinkOptions } from '../src/main/renderer/link.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

const EXAMPLES = resolve(import.meta.dirname, '../../../protocol/C3-host-ipc/examples');
const lines = (file: string) => readFileSync(join(EXAMPLES, file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => decodeLine(l)!);
const strip = ({ v: _v, type: _type, ...body }: Record<string, unknown>) => body;

/** A link forwarding to a fake agentd that records each POST; `capabilities` are her hello's. */
async function linked(capabilities: string[], run: (a: FakeAvatar, posted: [string, unknown][], log: string[]) => Promise<void>,
  extra: Partial<LinkOptions> = {}) {
  const posted: [string, unknown][] = [], log: string[] = [];
  const forwarding = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: (l) => log.push(l), post: async (path, body) => {
    posted.push([path, body]);
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  const dir = mkdtempSync(join(tmpdir(), 'c3-ms-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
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

test('body_state and body_action lines reach their routes unchanged and in order with receipts', async () => {
  const sent = readFileSync(join(EXAMPLES, 'avatar-to-companion-v29.ndjson'), 'utf8').split('\n').filter((l) => l.trim() !== '')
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

test('her latest body_state goes to agentd again once her capabilities arrive there, until the renderer link is lost', async () => {
  const posts: unknown[] = [];
  const fw = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: () => {}, post: async (path, body) => {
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

test('a body_state still waiting in the queue when the renderer link is lost is not posted', async () => {
  const posts: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: () => {}, post: async (path) => {
    posts.push(path);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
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
  const fw = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: () => {}, post: async (path) => {
    posts.push(path);
    if (path === '/behavior/receipts') await new Promise<void>((r) => { release = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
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

test('forwarding caps its pending queue, dropping oldest non-critical state updates before receipts, and stop clears queued work', async () => {
  const posted: { path: string; body: unknown }[] = [];
  let releaseFirst: (() => void) | null = null;
  const fw = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: () => {}, post: async (path, body) => {
    posted.push({ path, body });
    if (posted.length === 1) await new Promise<void>((r) => { releaseFirst = r; });
    return { status: path === '/behavior/receipts' ? 200 : 204, body: null };
  } });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'first', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
    assert.ok(await until(1, () => releaseFirst !== null));
    // Flood beyond MAX_FORWARD_QUEUE with non-critical motion_state updates and one critical receipt.
    fw.onBehaviorReceipt({ behavior_id: 'keep-me', phase: 'completed', reason: null, at_ms: 1, turn_generation: 1 });
    for (let i = 0; i < MAX_FORWARD_QUEUE + 50; i += 1) {
      fw.onMotionState({ origin: 'agent', behavior_id: `m-${i}`, phase: 'cycle_end', resting: false, busy: false, clip: 'idle' });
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
  const fw2 = agentdForwarding({ epoch: 1, agentdRunning: () => true, log: () => {}, post: async (path) => {
    afterStop.push(path);
    if (afterStop.length === 1) await new Promise<void>((r) => { releaseStop = r; });
    return { status: 200, body: null };
  } });
  fw2.onBehaviorReceipt({ behavior_id: 'a', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
  assert.ok(await until(1, () => releaseStop !== null));
  fw2.onBehaviorReceipt({ behavior_id: 'b', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
  fw2.onMotionState({ origin: 'agent', behavior_id: 'c', phase: 'started', resting: false, busy: false, clip: 'idle' });
  fw2.stop();
  fw2.onBehaviorReceipt({ behavior_id: 'd', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
  releaseStop!();
  await sleep(20);
  assert.deepEqual(afterStop, ['/behavior/receipts']);
});
