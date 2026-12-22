// CharacterSwitch and agentd: a refused POST /character is tried again while agentd runs,
// and prepare's same_character means agentd's half of the switch is already done.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CharacterSwitch, type SetResult, type SwitchPorts } from '../src/common/switch.ts';
import { settle } from './wait.ts';

function setup(over: Partial<SwitchPorts> = {}) {
  const ports: SwitchPorts = {
    agentdRunning: () => true,
    prepare: async (id) => ({ kind: 'prepared', switchId: id }),
    commit: async () => ({ kind: 'committed' }),
    abort: async () => ({ kind: 'aborted' }),
    setAgentdCharacter: async () => ({ kind: 'changed', changed: true }),
    readAgentd: async () => null,
    setCharacter: () => true, restartAvatar: () => {}, persist: () => {}, renderable: () => true, known: () => true, log: () => {}, record: () => {},
    ...over,
  };
  return new CharacterSwitch(ports);
}

const refused: SetResult = { kind: 'rejected', status: 409, reason: 'switching' };

test('a switch committed while a retry waits ends the retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posts: string[] = [];
  const sw = setup({ setAgentdCharacter: async (id) => { posts.push(id); return refused; } });
  sw.avatar({ kind: 'current', id: 'a' });
  sw.agentdReported('z');
  await settle(20);
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.deepEqual(await outcome, { kind: 'switched' });
  assert.equal(sw.agentd, 'b');
  t.mock.timers.tick(sw.agentdRetryMax * 1000);
  await settle(20);
  assert.deepEqual(posts, ['a']);
});

test('prepare\'s same_character, then the avatar refuses: agentd is set back onto the old character', async () => {
  const posts: string[] = [];
  const sw = setup({
    prepare: async () => ({ kind: 'rejected', status: 409, reason: 'same_character' }),
    setAgentdCharacter: async (id) => { posts.push(id); return { kind: 'changed', changed: true }; },
  });
  sw.avatar({ kind: 'current', id: 'a' });
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'failed', id: 'b', reason: 'no_such_character' });
  assert.deepEqual(await outcome, { kind: 'failed', stage: 'avatar', reason: 'no_such_character' });
  await settle(20);
  assert.deepEqual(posts, ['a']);
  assert.equal(sw.agentd, 'a');
});

test('from a text-only character: no hello in time is switch_timeout; a hello of another character is its fallback\'s code, else wrong_character', async () => {
  const sw = setup({ restartAvatar: () => {}, renderable: (id) => id !== 'a' });
  sw.helloTimeout = 0.05;
  sw.avatar({ kind: 'current', id: 'a' });
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'failed', stage: 'avatar', reason: 'switch_timeout', detail: 'no hello within 0.05 s' });
  sw.helloTimeout = 60;
  let outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'current', id: 'a', fallback: { requested: 'b', code: 'load_failed', detail: 'DecodingError: frame.bin' } });
  assert.deepEqual(await outcome, { kind: 'failed', stage: 'avatar', reason: 'load_failed', detail: 'DecodingError: frame.bin' });
  outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'current', id: 'a' });
  assert.deepEqual(await outcome, { kind: 'failed', stage: 'avatar', reason: 'wrong_character', detail: 'hello character a' });
});

test('without an avatar linked a pick is remembered and the renderer restarted as it; agentd follows its hello', async () => {
  const persisted: string[] = [], restarts: string[] = [], posts: string[] = [];
  let linked = false;
  const sw = setup({
    persist: (id) => persisted.push(id), restartAvatar: (id) => restarts.push(id), renderable: (id) => id !== 't',
    setCharacter: () => linked, setAgentdCharacter: async (id) => { posts.push(id); return { kind: 'changed', changed: true }; },
  });
  sw.agentdReported('a');
  // No hello yet: the renderer did not start or load.
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  assert.deepEqual([persisted, restarts, sw.current], [['b'], ['b'], null]);
  sw.avatar({ kind: 'current', id: 'b' });
  await settle(20);
  assert.deepEqual([sw.current, posts, sw.agentd], ['b', ['b'], 'b']);
  // Linked once and gone since: the renderer starts again as the pick, whose hello is the switch.
  const outcome = sw.switchOutcome('c');
  await settle(20);
  assert.deepEqual([persisted, restarts], [['b', 'c'], ['b', 'c']]);
  sw.avatar({ kind: 'current', id: 'c' });
  assert.deepEqual(await outcome, { kind: 'switched' });
  // Linked: set_character, no restart.
  linked = true;
  const shown = sw.switchOutcome('d');
  await settle(20);
  sw.avatar({ kind: 'changed', id: 'd' });
  assert.deepEqual(await shown, { kind: 'switched' });
  assert.deepEqual([persisted, restarts, sw.current], [['b', 'c', 'd'], ['b', 'c'], 'd']);
});

test('without an avatar linked a text-only pick is current at once and agentd is set onto it', async () => {
  const restarts: string[] = [], posts: string[] = [];
  const sw = setup({ restartAvatar: (id) => restarts.push(id), renderable: (id) => id !== 't',
    setAgentdCharacter: async (id) => { posts.push(id); return { kind: 'changed', changed: true }; } });
  sw.agentdReported('a');
  assert.deepEqual(await sw.switchOutcome('t'), { kind: 'switched' });
  await settle(20);
  assert.deepEqual([sw.current, restarts, posts, sw.agentd], ['t', ['t'], ['t'], 't']);
});

test('emptied: with the last character uninstalled none is current, shown or agentd\'s until a new one says hello', async () => {
  const sw = setup({ known: (id) => id !== 'a' });
  sw.avatar({ kind: 'current', id: 'a' });
  sw.agentdReported('a');
  await settle(20);
  sw.emptied();
  assert.deepEqual(sw.view, { current: null, shown: null, agentd: null, pending: null, switching: false, failure: null });
  assert.deepEqual(await sw.switchOutcome('a'), { kind: 'noAvatar' });
  sw.avatar({ kind: 'current', id: 'b' });
  assert.equal(sw.current, 'b');
});

test('the package reservation owns its switch through rollback and only its owner can use or release it', async () => {
  const persisted: string[] = [], aborted: string[] = [];
  const sw = setup({
    renderable: () => false,
    commit: async () => ({ kind: 'rejected', status: 409, reason: 'switching' }),
    abort: async (id) => (aborted.push(id), { kind: 'aborted' }),
    persist: (id) => persisted.push(id),
  });
  sw.agentdReported('a');
  const hold = sw.hold();
  assert.ok(hold);
  assert.equal(sw.hold(), null);
  const busy = { kind: 'failed', stage: 'prepare', reason: '正在导入动作，请在导入完成后再切换角色' };
  assert.deepEqual(await sw.switchOutcome('c'), busy);
  assert.deepEqual(await hold.switchOutcome('b'), { kind: 'failed', stage: 'commit', reason: 'switching' });
  assert.deepEqual(aborted, ['b']);
  assert.deepEqual(persisted, ['b', 'a']);
  assert.equal(sw.current, 'a');
  assert.equal(sw.held, true);
  hold.release();
  const next = sw.hold();
  assert.ok(next);
  hold.release();
  assert.equal(sw.ownsHold(hold), false);
  assert.equal(sw.ownsHold(next), true);
  assert.deepEqual(await hold.switchOutcome('c'), busy);
  next.release();
  assert.equal(sw.held, false);
});
