import { afterEach, expect, it, vi } from 'vitest';
import { AgentdCallError, get } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';

function install(routes: MockRoute[]) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
}

afterEach(() => {
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it.each([
  ['an agentd refusal', { status: 409, body: { error: 'version_conflict', current_version: 3 } }, { status: 409, code: 'version_conflict', body: { current_version: 3 } }],
  ['a failure without a code', { status: 500, body: { ok: false } }, { status: 500, code: 'http_500' }],
  ['a lost agentd', { status: 0, body: null, error: { code: 'offline' } }, { status: 0, code: 'offline', body: null }],
])('%s throws with its status, code and body', async (_, reply, error) => {
  install([{ method: 'GET', path: '/c', handler: () => reply }]);
  const e = await get('/c').then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(AgentdCallError);
  expect(e).toMatchObject(error);
});
