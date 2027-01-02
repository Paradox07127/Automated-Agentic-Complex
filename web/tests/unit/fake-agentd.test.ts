import { expect, it, vi } from 'vitest';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { createFakeBridge } from '../../src/bridge/fake';

const key = (k: string) => ({ 'Idempotency-Key': k });

it('keeps an Idempotency-Key for one request, as agentd does', async () => {
  let down = false;
  const create = vi.fn(async () => (down ? { status: 503, body: { error: 'busy' } } : { status: 201, body: { n: create.mock.calls.length } }));
  const request = createDispatcher([{ method: 'POST', path: '/timed', handler: create }]);

  const both = await Promise.all([request('POST', '/timed', { at: 1 }, key('a')), request('POST', '/timed', { at: 1 }, key('a'))]);
  expect(both.map((r) => r.body)).toEqual([{ n: 1 }, { n: 1 }]);
  expect(await request('POST', '/timed', { at: 2 }, key('a'))).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
  expect(create).toHaveBeenCalledTimes(1);

  down = true;
  expect((await request('POST', '/timed', { at: 1 }, key('b'))).status).toBe(503);
  down = false;
  expect((await request('POST', '/timed', { at: 1 }, key('b'))).status).toBe(201);
});

it('ignores an Idempotency-Key where agentd does', async () => {
  const quiet = vi.fn(() => ({ status: 200, body: {} }));
  const request = createDispatcher([{ method: 'PUT', path: '/observation/quiet', handler: quiet }]);
  await request('PUT', '/observation/quiet', {}, key('a'));
  await request('PUT', '/observation/quiet', {}, key('a'));
  expect(quiet).toHaveBeenCalledTimes(2);
  expect((await request('GET', '/nope', undefined, key('a'))).status).toBe(404);
});

it('hands a route the whole query, and its reply back unchanged', async () => {
  const bridge = createFakeBridge({
    surface: 'main',
    routes: [
      { method: 'GET', path: '/state', handler: () => ({ status: 403, body: { error: 'no' } }) },
      { method: 'GET', path: '/echo', handler: ({ query }) => ({ status: 200, body: query.get('q') }) },
    ],
  });
  expect((await bridge.agentd.request('GET', '/state')).body).toEqual({ error: 'no' });
  expect((await bridge.agentd.request('GET', '/echo?q=a?b')).body).toBe('a?b');
});
