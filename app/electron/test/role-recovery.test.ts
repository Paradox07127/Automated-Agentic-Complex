import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChildState } from '../src/common/agentd.ts';
import type { AvatarHello } from '../src/common/c3.ts';
import { activateRoleFromEmpty } from '../src/main/role-recovery.ts';

const hello = (pid: number, character?: string): AvatarHello =>
  ({ v: 1, type: 'hello', role: 'avatar', protocol: 1, pid, character, capabilities: [] });
/** Product deadlines with a fast poll: only the test that waits out a deadline shortens it. */
const timing = { timeoutMs: 60_000, pollMs: 1, restoreMs: 10_000 };

function fixture() {
  let agentdPid = 10, agentdCharacter: string | null = null, agentdState: ChildState = { kind: 'running' };
  let rendererPid: number | undefined, rendererHello: AvatarHello | null = null, rendererState: ChildState = { kind: 'stopped' };
  const events: string[] = [];
  const ports: Parameters<typeof activateRoleFromEmpty>[1] = {
    backend: {
      async select(id) {
        events.push(`backend:${id}`);
        agentdPid += 1;
        agentdCharacter = id;
        agentdState = { kind: 'running' };
      },
      pid: () => agentdPid,
      state: () => agentdState,
      async character() {
        events.push(`authenticated:${agentdCharacter}`);
        return agentdCharacter;
      },
    },
    renderer: {
      async select(id) {
        events.push(`renderer:${id}`);
        rendererPid = id === null ? undefined : 20;
        rendererState = { kind: id === null ? 'stopped' : 'running' };
        rendererHello = id === null ? null : hello(20, id);
      },
      pid: () => rendererPid,
      state: () => rendererState,
      hello: () => rendererHello,
    },
    persist: () => (events.push('persist'), true),
    log: (line) => events.push(line),
  };
  return {
    ports, events,
    failRenderer: () => { rendererState = { kind: 'failed', reason: 'exit 78', code: 'load_failed' }; rendererHello = null; },
    failBackend: () => { agentdState = { kind: 'failed', reason: 'launch failed', code: 'launch_failed' }; },
  };
}

test('a renderer that exits before C3 leaves the original no-role backend authenticated and available for immediate retry', async () => {
  const f = fixture(), renderer = f.ports.renderer!;
  const launch = renderer.select;
  renderer.select = async (id) => {
    await launch(id);
    if (id !== null) f.failRenderer();
  };
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: false, stage: 'avatar', reason: 'load_failed' });
  assert.deepEqual(f.events, ['authenticated:null', 'renderer:birch', 'renderer:null']);
  assert.equal(f.ports.backend.pid(), 10);
  renderer.select = launch;
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: true, rendererReady: true });
  assert.deepEqual(f.events.slice(3), ['authenticated:null', 'renderer:birch', 'backend:birch', 'authenticated:birch', 'persist']);
});

test('a rendered role waits for a fresh exact C3 hello from the supervised PID and then an authenticated new backend', async () => {
  const f = fixture(), renderer = f.ports.renderer!;
  const stale = hello(20, 'birch');
  const actual = renderer.hello;
  let reads = 0;
  renderer.hello = () => {
    reads += 1;
    if (reads <= 2) return stale;
    if (reads === 3) return hello(99, 'birch');
    f.events.push('exact C3');
    return actual();
  };
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: true, rendererReady: true });
  assert.deepEqual(f.events, ['authenticated:null', 'renderer:birch', 'exact C3',
    'backend:birch', 'authenticated:birch', 'exact C3', 'persist']);
});

test('a text-only choice starts only a new backend and persists after authenticated readiness', async () => {
  const f = fixture();
  f.ports.renderer = null;
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: true, rendererReady: false });
  assert.deepEqual(f.events, ['authenticated:null', 'backend:birch', 'authenticated:birch', 'persist']);
});

test('the old backend PID cannot acknowledge even the requested role', async () => {
  const f = fixture(), select = f.ports.backend.select, read = f.ports.backend.character, pid = f.ports.backend.pid;
  let stale = false;
  f.ports.renderer = null;
  f.ports.backend.select = async (id) => {
    await select(id);
    stale = id !== null;
  };
  f.ports.backend.pid = () => stale ? 10 : pid();
  f.ports.backend.character = async () => {
    assert.equal(stale, false, 'the stale backend must not be queried for selected-character readiness');
    return read();
  };
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, { ...timing, timeoutMs: 25 }),
    { ok: false, stage: 'prepare', reason: 'switch_timeout' });
  assert.deepEqual(f.events, ['authenticated:null', 'backend:birch', 'backend:null', 'authenticated:null']);
});

test('a missing explicit C3 character fails without applying the HostLink default to the choice', async () => {
  const f = fixture(), renderer = f.ports.renderer!;
  renderer.hello = () => renderer.pid() === 20 ? hello(20) : null;
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: false, stage: 'avatar', reason: 'wrong_character' });
  assert.deepEqual(f.events, ['authenticated:null', 'renderer:birch', 'renderer:null']);
});

test('failure after C6 start returns after restoring an authenticated empty backend and stops the renderer', async () => {
  const f = fixture(), select = f.ports.backend.select;
  f.ports.backend.select = async (id) => {
    await select(id);
    if (id !== null) f.failBackend();
  };
  assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: false, stage: 'prepare', reason: 'launch_failed' });
  assert.deepEqual(f.events, ['authenticated:null', 'renderer:birch', 'backend:birch',
    'renderer:null', 'backend:null', 'authenticated:null']);
  assert.equal(f.ports.backend.pid(), 12);
});

test('a C3 loss while C6 responds or a failed save never leaves the uncommitted role active', async () => {
  for (const failure of ['avatar', 'prepare'] as const) {
    const f = fixture(), read = f.ports.backend.character;
    f.ports.backend.character = async () => {
      const role = await read();
      if (role === 'birch' && failure === 'avatar') f.failRenderer();
      return role;
    };
    f.ports.persist = () => { f.events.push('save failed'); return false; };
    assert.deepEqual(await activateRoleFromEmpty('birch', f.ports, timing), { ok: false, stage: failure, reason: 'load_failed' });
    assert.equal(f.events.includes('save failed'), failure === 'prepare');
    assert.deepEqual(f.events.slice(-3), ['renderer:null', 'backend:null', 'authenticated:null']);
  }
});
