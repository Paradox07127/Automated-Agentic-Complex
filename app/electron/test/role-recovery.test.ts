import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChildState } from '../src/common/agentd.ts';
import type { AvatarHello } from '../src/common/c3.ts';
import { activateRoleFromEmpty } from '../src/main/role-recovery.ts';

const timing = { timeoutMs: 60_000, pollMs: 1, restoreMs: 10_000 };

/** Both children empty; `fails` is where choosing a role goes wrong. */
function app(fails: { at: 'renderer' | 'backend' | 'save' | null }) {
  const now = { backend: null as string | null, renderer: null as string | null, saved: false };
  let backendPid = 10, rendererPid = 20, backendState: ChildState = { kind: 'running' }, hello: AvatarHello | null = null;
  const ports: Parameters<typeof activateRoleFromEmpty>[1] = {
    backend: {
      select: async (id) => {
        backendPid += 1;
        now.backend = id;
        backendState = id !== null && fails.at === 'backend' ? { kind: 'failed', reason: '', code: 'launch_failed' } : { kind: 'running' };
      },
      pid: () => backendPid, state: () => backendState, character: async () => now.backend,
    },
    renderer: {
      select: async (id) => {
        now.renderer = id;
        rendererPid += 1;
        hello = id === null || fails.at === 'renderer' ? null : { v: 1, type: 'hello', role: 'avatar', protocol: 1, pid: rendererPid, character: id, capabilities: [] };
      },
      pid: () => rendererPid, hello: () => hello,
      state: () => (now.renderer === null ? { kind: 'stopped' } : fails.at === 'renderer' ? { kind: 'failed', reason: 'exit 78', code: 'load_failed' } : { kind: 'running' }),
    },
    persist: () => (now.saved = fails.at !== 'save'),
    log: () => {},
  };
  return { ports, now };
}

test('a role that fails to load, to start or to be saved leaves the app without one and unsaved, and the next try works', async () => {
  for (const [at, stage, reason] of [['renderer', 'avatar', 'load_failed'], ['backend', 'prepare', 'launch_failed'], ['save', 'prepare', 'load_failed']] as const) {
    const fails: Parameters<typeof app>[0] = { at }, { ports, now } = app(fails);
    assert.deepEqual(await activateRoleFromEmpty('birch', ports, timing), { ok: false, stage, reason });
    assert.deepEqual(now, { backend: null, renderer: null, saved: false }, at);
    fails.at = null;
    assert.deepEqual(await activateRoleFromEmpty('birch', ports, timing), { ok: true, rendererReady: true });
    assert.deepEqual(now, { backend: 'birch', renderer: 'birch', saved: true }, at);
  }
});

test('a text-only role needs no renderer; one that never answers ends as a timeout', async () => {
  const { ports, now } = app({ at: null });
  assert.deepEqual(await activateRoleFromEmpty('birch', { ...ports, renderer: null }, timing), { ok: true, rendererReady: false });
  assert.equal(now.saved, true);
  const silent = app({ at: null });
  silent.ports.renderer!.hello = () => null;
  assert.deepEqual(await activateRoleFromEmpty('birch', silent.ports, { ...timing, timeoutMs: 25 }), { ok: false, stage: 'avatar', reason: 'switch_timeout' });
  assert.deepEqual(silent.now, { backend: null, renderer: null, saved: false });
});
