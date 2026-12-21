import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdForwarding, TRACE_FORWARD } from '../src/main/agentd/forward.ts';
import { currentCharacterOf, handleSettingsChanged, pagesRoot, savedDevModeReader, webMissing } from '../src/main/wiring.ts';

const flush = () => new Promise((r) => setImmediate(r));
const EVENT = { v: 1, producer: 'avatar', producer_epoch: 1, seq: 1, kind: 'k' } as const;
const MOTION_REQUEST = { request_id: 'm1', behavior_id: 'b1', seconds: 1, kind: 'turn', geometry: { yaw: 0 } } as const;

test('while agentd is not running no trace post goes out and nothing is logged; once it runs the held events go, failures logged once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let running = false, status = 0;
  const posts: unknown[] = [], lines: string[] = [];
  const fw = agentdForwarding({ epoch: 1, post: async (_path, body) => (posts.push(body), { status, body: null }), log: (l) => lines.push(l),
    agentdRunning: () => running });
  const advance = async (ms: number) => {
    for (let i = 0; i < ms / 100; i += 1) {
      t.mock.timers.tick(100);
      await flush();
    }
  };
  try {
    fw.onTrace([EVENT]);
    await advance(5000);
    assert.deepEqual([posts.length, lines], [0, []]);
    // Running but not answering: retried, logged at the first failure only.
    running = true;
    await advance(2000);
    assert.ok(posts.length >= 3, String(posts.length));
    assert.deepEqual(lines, ['trace forward events=1 status=0']);
    status = 200;
    await advance(600);
    assert.deepEqual(posts.at(-1), { events: [EVENT] });
    assert.deepEqual(lines, ['trace forward events=1 status=0', 'trace forward events=1 status=200']);
  } finally {
    fw.stop();
  }
});

test('trace, behavior receipts in their order and motion requests reach agentd on their routes', async () => {
  const posts: [string, unknown][] = [], lines: string[] = [];
  let release: (() => void) | null = null;
  const fw = agentdForwarding({
    epoch: 1,
    agentdRunning: () => true,
    post: async (path, body) => {
      posts.push([path, body]);
      if (path === '/behavior/receipts' && (body as { behavior_id: string }).behavior_id === 'b1') await new Promise<void>((r) => { release = r; });
      if (path === '/trace/events') return { status: 200, body: { rejected: [{ error: 'bad_kind' }] } };
      return { status: path === '/motions/generate' ? 500 : 200, body: null };
    },
    log: (line) => lines.push(line),
  });
  try {
    fw.onBehaviorReceipt({ behavior_id: 'b1', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
    fw.onBehaviorReceipt({ behavior_id: 'b2', phase: 'running', reason: null, at_ms: 1, turn_generation: 1 });
    await flush();
    assert.deepEqual(posts.map(([p]) => p), ['/behavior/receipts']);
    release!();
    await flush();
    await flush();
    assert.deepEqual(posts.map(([p, b]) => `${p} ${(b as { behavior_id: string }).behavior_id}`), ['/behavior/receipts b1', '/behavior/receipts b2']);
    fw.onMotionRequest(MOTION_REQUEST);
    await flush();
    assert.deepEqual(posts.at(-1), ['/motions/generate', MOTION_REQUEST]);
    assert.ok(lines.includes('motion request forward request_id=m1 status=500'), lines.join('\n'));
    fw.onTrace([EVENT]);
    await new Promise((r) => setTimeout(r, TRACE_FORWARD.flushAfter * 1000 + 150));
    assert.deepEqual(posts.at(-1), ['/trace/events', { events: [EVENT] }]);
    assert.ok(lines.includes('trace forward events=1 rejected=1 error=bad_kind'), lines.join('\n'));
  } finally {
    fw.stop();
  }
});

test('the tray reads 开发者模式 from a live page in bounded time: a hung page leaves the last value read, a crashed one is not asked', async () => {
  const asked: string[] = [], waits: number[] = [];
  let answer: Promise<unknown> = Promise.resolve('1');
  const crashed = { isCrashed: () => true, executeJavaScript: async () => { asked.push('crashed'); return '0'; } };
  const live = { isCrashed: () => false, executeJavaScript: () => { asked.push('live'); return answer; } };
  const hung = () => new Promise<unknown>(() => {});
  const read = savedDevModeReader({ pages: () => [crashed, live], packaged: true, log: () => {},
    wait: async (ms) => { waits.push(ms); } });
  answer = hung();
  assert.equal(await read(), false, 'the build default before any read');
  answer = Promise.resolve('1');
  assert.equal(await read(), true);
  answer = hung();
  assert.equal(await read(), true, 'the last value read');
  assert.deepEqual(asked, ['live', 'live', 'live']);
  assert.ok(waits.every((ms) => ms > 0 && ms <= 500));
});

test("desktop.onState's and the preview's character is the switch's current one, which a text-only character keeps from the renderer's", () => {
  // Switched from the rendered si to the text-only cedar: the stopped renderer still reports si.
  assert.equal(currentCharacterOf({ current: 'cedar' }, { currentCharacter: 'si' }, 'si'), 'cedar');
  assert.equal(currentCharacterOf({ current: null }, { currentCharacter: 'si' }, 'cedar'), 'si', 'before the first hello: the renderer\'s');
  assert.equal(currentCharacterOf(null, null, 'si'), 'si');
  assert.equal(currentCharacterOf(null, null, ''), null);
});

test('a packaged app never takes the repo\'s web/dist, and its error page never asks for an npm build', () => {
  const base = { devWeb: null, webSrc: '/repo/web', packaged: null, webDist: null, uiArt: null, devResources: null };
  assert.deepEqual(pagesRoot(base), { root: null, art: null });
  const failed = webMissing({ bootstrapError: new Error('界面组件无法使用：web-ui entrypointMissing'), packaged: true, webDist: '/r/web/dist' });
  assert.deepEqual(failed, { title: '启动准备失败', text: '界面组件无法使用：web-ui entrypointMissing' });
  const bare = webMissing({ bootstrapError: null, packaged: true, webDist: '/r/web/dist' });
  assert.equal(bare.title, '界面组件缺失');
  for (const page of [failed, bare]) assert.doesNotMatch(page.text, /npm|web\/dist/);
  assert.match(webMissing({ bootstrapError: null, packaged: false, webDist: '/r/web/dist' }).text, /\/r\/web\/dist.*npm --prefix web run build/);
});

test('handleSettingsChanged forwards valid settings_changed keys from /feed and ignores malformed or unrelated events', () => {
  const seen: string[][] = [];
  const cb = (keys: string[]) => seen.push(keys);
  handleSettingsChanged({ event: 'line', id: '1', data: '{"keys":["mute"]}' }, cb);
  handleSettingsChanged({ event: 'settings_changed', id: '2', data: 'not-json' }, cb);
  handleSettingsChanged({ event: 'settings_changed', id: '3', data: '{"keys":[]}' }, cb);
  handleSettingsChanged({ event: 'settings_changed', id: '4', data: '{"keys":["plugins.screen_reading", 123, "", "mute"]}' }, cb);
  assert.deepEqual(seen, [['plugins.screen_reading', 'mute']]);
});
