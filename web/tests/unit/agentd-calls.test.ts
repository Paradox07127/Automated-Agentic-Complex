import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { AgentdCallError, BRIDGE_REFUSED, del, get, isConflict, patch, post, put, seg } from '../../src/bridge/agentd';
import type { MockRoute } from '../../src/mock/types';

const echo = (method: MockRoute['method'], path: string): MockRoute => ({ method, path, handler: ({ body }) => ({ status: 200, body: { got: body ?? null } }) });

/** Fake bridge with extra routes, installed as `window.agenticComplex`; returns the request spy. */
function install(routes: MockRoute[] = []) {
  const bridge = createFakeBridge({ surface: 'main', still: true, routes });
  window.agenticComplex = bridge;
  return vi.spyOn(bridge.agentd, 'request');
}

async function thrown(p: Promise<unknown>): Promise<AgentdCallError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(AgentdCallError);
  return e as AgentdCallError;
}

afterEach(() => {
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('agentd call body defaults', () => {
  it('sends {} for POST, PUT and PATCH without a body', async () => {
    const spy = install([echo('POST', '/x'), echo('PUT', '/x'), echo('PATCH', '/x')]);
    expect(await post('/x')).toEqual({ got: {} });
    expect(await put('/x')).toEqual({ got: {} });
    expect(await patch('/x')).toEqual({ got: {} });
    expect(spy.mock.calls.map((c) => c[2])).toEqual([{}, {}, {}]);
  });

  it('sends no body to the routes agentd does not read', async () => {
    const paths = ['/voice/reset', '/sessions/own%3Aabc/interrupt', '/tasks/t1/accept', '/tasks/t1/reject', '/commitments/c1/cancel', '/commitments/c1/complete'];
    const spy = install(paths.map((p) => echo('POST', p)));
    for (const p of paths) expect(await post(p), p).toEqual({ got: null });
    expect(spy.mock.calls.map((c) => c[2])).toEqual(paths.map(() => undefined));
  });

  it('sends DELETE without a body unless the caller passes one', async () => {
    const spy = install([echo('DELETE', '/x')]);
    expect(await del('/x')).toEqual({ got: null });
    expect(await del('/x', { expected_version: 2 })).toEqual({ got: { expected_version: 2 } });
    expect(spy.mock.calls.map((c) => c[2])).toEqual([undefined, { expected_version: 2 }]);
  });

  it('seg encodes one path segment but keeps the colon (/sessions matches `own:` literally)', () => {
    expect(seg('own:ab/c')).toBe('own:ab%2Fc');
    expect(seg('job:1a7e')).toBe('job:1a7e');
  });
});

describe('agentd call errors', () => {
  it('throws AgentdCallError with code, detail and the whole body on non-2xx', async () => {
    install([
      { method: 'POST', path: '/c', handler: () => ({ status: 409, body: { error: 'version_conflict', current_version: 3 } }) },
      { method: 'GET', path: '/d', handler: () => ({ status: 503, body: { error: 'no_memory', detail: '记忆功能未开启', runtime: 'codex' } }) },
      { method: 'GET', path: '/e', handler: () => ({ status: 500, body: { ok: false } }) },
    ]);
    const c = await thrown(post('/c', { expected_version: 2 }));
    expect([c.status, c.code, c.detail, c.body]).toEqual([409, 'version_conflict', undefined, { error: 'version_conflict', current_version: 3 }]);
    expect(isConflict(c)).toBe(true);
    const d = await thrown(get('/d'));
    expect([d.status, d.code, d.detail, d.message]).toEqual([503, 'no_memory', '记忆功能未开启', '记忆功能未开启']);
    expect(d.body).toEqual({ error: 'no_memory', detail: '记忆功能未开启', runtime: 'codex' });
    const e = await thrown(get('/e'));
    expect([e.status, e.code, e.body]).toEqual([500, 'http_500', { ok: false }]);
  });

  it('tells offline apart from a bridge refusal', async () => {
    install([
      { method: 'GET', path: '/off', handler: () => ({ status: 0, body: null, error: { code: 'offline', detail: 'agentd is unreachable' } }) },
      { method: 'GET', path: '/host', handler: () => ({ status: 0, body: null, error: { code: 'route_class', detail: 'host_only' } }) },
    ]);
    const off = await thrown(get('/off'));
    const host = await thrown(get('/host'));
    expect([off.status, off.code, off.body]).toEqual([0, 'offline', null]);
    expect([host.status, host.code, host.body]).toEqual([0, 'route_class', null]);
    expect(BRIDGE_REFUSED.has(off.code)).toBe(false);
    expect(BRIDGE_REFUSED.has(host.code)).toBe(true);
  });
});
