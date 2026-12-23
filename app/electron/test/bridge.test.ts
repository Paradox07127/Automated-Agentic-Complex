import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handle, type Handler, type Surface } from '../src/common/bridge.ts';
import { ORIGIN } from '../src/common/ui.ts';

const page = { mainFrame: true, origin: ORIGIN };

test('only the main frame of our own pages reaches an op, and only an op of its surface', () => {
  const ran: string[] = [];
  const handlers = new Map<string, Handler>(['app.info', 'stack.decide', 'settings.save'].map((op) => [op, () => ran.push(op)]));
  const code = (surface: Surface, sender: typeof page, message: unknown) => {
    const reply = handle(surface, sender, message, handlers);
    return 'ok' in reply && !reply.ok ? reply.error.code : 'ran';
  };
  assert.equal(code('main', { mainFrame: false, origin: ORIGIN }, { op: 'app.info', args: [] }), 'forbidden_frame');
  assert.equal(code('main', { mainFrame: true, origin: 'https://example.com' }, { op: 'app.info', args: [] }), 'forbidden_origin');
  for (const [surface, op] of [['main', 'stack.decide'], ['stack', 'settings.save'], ['onboarding', 'app.info'], ['main', '__proto__']] as const) {
    assert.equal(code(surface, page, { op, args: [] }), 'op_not_allowed', `${surface} ${op}`);
  }
  for (const message of [null, 'app.info', { args: [] }, { op: 'app.info', args: 'x' }]) assert.equal(code('main', page, message), 'invalid_args');
  assert.deepEqual(ran, []);
});

test('a failed op is recorded without its arguments or the detail, which may hold private text', async () => {
  const recorded: unknown[] = [];
  const handlers = new Map<string, Handler>([['app.info', () => { throw new Error('boom /Users/someone/secret'); }]]);
  await handle('main', page, { op: 'app.info', args: ['private'] }, handlers, undefined, (...args) => recorded.push(args));
  assert.deepEqual(recorded, [['app.info', 'op_failed']]);
});
