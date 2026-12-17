import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collaborationEntry, panelLocation } from '../src/main/stream/entry.ts';
import { settle } from './wait.ts';

test('the panel opens clear of the figure and bubble on a display with a negative origin', () => {
  const area = { x: -1600, y: 200, width: 1600, height: 900 };
  const size = { width: 610, height: 98 };
  const original = panelLocation(area, size, []);
  const moved = panelLocation(area, size, [{ ...original, ...size }, { ...original, ...size, x: -1580 }]);
  assert(moved.x >= area.x && moved.y >= area.y);
  assert(moved.x + size.width <= 0 && moved.y + size.height <= 1100);
  assert(moved.y + size.height < original.y);
});

test('explicit scoped consent is the only start path, revoked grants or a concurrent stop win', async () => {
  const calls: unknown[] = [];
  let grant = true, saved = false, enabled = false, approve = false;
  let hold = Promise.resolve();
  const entry = collaborationEntry({
    client: { json: async (_, path, body) => {
      if (path === '/live/key') return { status: 200, body: { has_key: saved } };
      calls.push([path, body]);
      return { status: 200, body: {} };
    } },
    enabled: () => enabled, paused: () => false, focus: () => { calls.push('focus'); return true; },
    permissions: async () => ({ ok: true, result: { accessibility: 'notApplicable', screenRecording: grant ? 'granted' : 'denied' } }),
    confirm: async scope => { calls.push(scope); await hold; return approve; },
    inform: reason => calls.push(reason),
  });
  await entry('window');
  enabled = true;
  await entry('window');
  saved = true;
  await entry('desktop');
  await entry('focus');
  assert.deepEqual(calls, ['disabled', 'key', 'desktop', 'focus']);
  calls.length = 0;
  approve = true;
  let finish!: () => void;
  hold = new Promise<void>(ok => { finish = ok; });
  const pending = entry('window');
  await settle(4);
  grant = false;
  finish();
  await pending;
  assert.deepEqual(calls, ['window', 'grants']);
  grant = true;
  calls.length = 0;
  hold = new Promise<void>(ok => { finish = ok; });
  const old = entry('desktop');
  await settle(4);
  await entry('stop');
  finish();
  await old;
  await entry('window');
  assert.deepEqual(calls, ['desktop', ['/live/stop', undefined], 'window', ['/live/start', { scope: 'window', fps: 30, video: false }]]);
});

test('a timed-out panel must renew consent and cannot revive a closed session', async () => {
  const calls: unknown[] = [];
  let visible = true;
  const entry = collaborationEntry({
    client: { json: async (_, path, data) => {
      if (path === '/live/key') return { status: 200, body: { has_key: true } };
      calls.push(data);
      return { status: 200, body: {} };
    } },
    enabled: () => true, paused: () => false, focus: () => true,
    permissions: async () => ({ ok: true, result: { accessibility: 'granted', screenRecording: 'granted' } }),
    confirm: async scope => { calls.push(scope); visible = calls.length > 1; return true; },
    inform: issue => calls.push(issue),
  });
  const resume = { current: () => visible, fps: 60 as const, video: true };
  await entry('desktop', resume);
  assert.deepEqual(calls, ['desktop']);
  visible = true;
  await entry('desktop', resume);
  assert.deepEqual(calls, ['desktop', 'desktop', { scope: 'desktop', fps: 60, video: true }]);
});
