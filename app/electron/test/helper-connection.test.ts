// HelperConnection's own checks of the helper wire (src/main/helper/client.ts), with no helper process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HelperConnection, MAX_LINE_BYTES } from '../src/main/helper/client.ts';

test('a request longer than max_line_bytes is refused here and never written', async () => {
  const written: string[] = [];
  const connection = new HelperConnection({ write: (line) => written.push(line), onBroken: () => {} });
  const reply = await connection.request('screens.list', { blob: 'x'.repeat(MAX_LINE_BYTES) });
  assert.equal(reply.ok ? '' : reply.error.code, 'bad_request');
  assert.deepEqual(written, []);
});

test('a result that does not fit its op in ops.json answers protocol_error to that request alone', async () => {
  const broken: string[] = [];
  const connection = new HelperConnection({ write: () => {}, onBroken: (r) => broken.push(r) });
  const answer = (id: number, result: unknown) => connection.feed(Buffer.from(`${JSON.stringify({ v: 1, id, ok: true, result })}\n`));
  const misfit = connection.request('windows.list');
  answer(1, { windows: [{ window_id: 3, pid: 9 }] });
  const fit = connection.request('windows.list');
  answer(2, { windows: [{ window_id: 3, pid: 9, bounds: { x: 0, y: 0, width: 1, height: 1 } }] });
  const [bad, good] = await Promise.all([misfit, fit]);
  assert.equal(bad.ok ? '' : bad.error.code, 'protocol_error');
  assert.deepEqual([good.ok && good.result.windows[0]!.bounds.width, broken], [1, []]);
});

test('a stray answer, an unknown event and an answer without a result leave the helper running; a wrong version or a too-long line ends it', async () => {
  for (const [last, ended] of [['{"v":2,"id":2,"ok":true}\n', true], ['x'.repeat(MAX_LINE_BYTES), true], ['', false]] as const) {
    const broken: string[] = [], events: string[] = [], logged: string[] = [];
    const connection = new HelperConnection({ write: () => {}, onBroken: (r) => broken.push(r), onEvent: (e) => events.push(e.event),
      log: (line) => logged.push(line) });
    const feed = (message: Record<string, unknown>) => connection.feed(Buffer.from(`${JSON.stringify({ v: 1, ...message })}\n`));
    const bare = connection.request('windows.list'), next = connection.request('windows.list');
    feed({ id: 77, ok: true, result: {} });
    feed({ event: 'later.news', data: {} });
    feed({ event: 'later.news', data: {} });
    feed({ event: 'presence.edge' });
    feed({ event: 'presence.edge', data: { edge: 'lock' } });
    feed({ id: 1, ok: true });
    connection.feed(Buffer.from(last));
    feed({ id: 2, ok: true, result: { windows: [] } });
    const [a, b] = await Promise.all([bare, next]);
    assert.equal(a.ok ? '' : a.error.code, 'protocol_error');
    assert.deepEqual([b.ok, broken.length, events, logged.length], [!ended, ended ? 1 : 0, ['presence.edge'], 2]);
  }
});
