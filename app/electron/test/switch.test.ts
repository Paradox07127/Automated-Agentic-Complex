import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdSwitchPorts, CharacterSwitch, type SwitchPorts } from '../src/common/switch.ts';
import { settle } from './wait.ts';

/** agentd and the renderer as the switch drives them; `saved` is the character the next launch starts as. */
function setup(over: Partial<SwitchPorts> = {}) {
  const now = { agentd: null as string | null, renderer: null as string | null, saved: null as string | null };
  const sw = new CharacterSwitch({
    agentdRunning: () => true,
    prepare: async (id) => ({ kind: 'prepared', switchId: id }),
    commit: async (id) => { now.agentd = id; return { kind: 'committed' }; },
    abort: async () => ({ kind: 'aborted' }),
    setAgentdCharacter: async (id) => { now.agentd = id; return { kind: 'changed', changed: true }; },
    readAgentd: async () => null, setCharacter: () => false, restartAvatar: (id) => { now.renderer = id; }, persist: (id) => { now.saved = id; },
    renderable: () => true, known: () => true, log: () => {}, record: () => {}, ...over,
  });
  return { sw, now };
}

test('a renderer that does not come up as the chosen character ends the switch as a timeout or with why, and the old one stays', async () => {
  const { sw, now } = setup({ renderable: (id) => id !== 'a' });
  sw.helloTimeout = 0.05;
  sw.avatar({ kind: 'current', id: 'a' });
  const failed = (outcome: object) => assert.deepEqual([(outcome as { reason: string }).reason, sw.current, now.saved, now.renderer], [expected, 'a', 'a', 'a']);
  let expected = 'switch_timeout';
  failed(await sw.switchOutcome('b'));
  sw.helloTimeout = 60;
  expected = 'load_failed';
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'current', id: 'a', fallback: { requested: 'b', code: 'load_failed' } });
  failed(await outcome);
});

test('with no renderer linked a choice is saved and started, and agentd follows her hello; a text-only one is current at once', async () => {
  const { sw, now } = setup({ renderable: (id) => id !== 't' });
  sw.agentdReported('a');
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  assert.deepEqual([now, sw.current], [{ agentd: null, renderer: 'b', saved: 'b' }, null]);
  sw.avatar({ kind: 'current', id: 'b' });
  await settle(20);
  assert.deepEqual([now.agentd, sw.current], ['b', 'b']);
  const text = setup({ renderable: () => false });
  await text.sw.switchOutcome('t');
  assert.equal(text.sw.current, 't');
});

test('a package operation keeps every other choice out until it ends, and a refused commit goes back to the character before', async () => {
  const { sw, now } = setup({ renderable: () => false, commit: async () => ({ kind: 'rejected', status: 409, reason: 'switching' }) });
  sw.agentdReported('a');
  const hold = sw.hold()!;
  assert.equal(sw.hold(), null);
  assert.equal((await sw.switchOutcome('c')).kind, 'failed');
  assert.deepEqual(await hold.switchOutcome('b'), { kind: 'failed', stage: 'commit', reason: 'switching' });
  assert.deepEqual([sw.current, now.saved], ['a', 'a']);
  hold.release();
  const next = sw.hold()!;
  hold.release();
  assert.equal((await hold.switchOutcome('c')).kind, 'failed');
  assert.equal(sw.held, true);
  next.release();
  assert.equal(sw.held, false);
});

test('a commit whose answer was lost but that agentd took leaves both on the new character', async () => {
  const { prepare, commit, abort } = agentdSwitchPorts({ json: async (_method, path) => {
    if (path === '/character/prepare') return { status: 200, body: { switch_id: 's1' } };
    if (path === '/character/commit') throw new Error('socket hang up');
    return { status: 409, body: { error: 'committed' } };
  } });
  const { sw, now } = setup({ renderable: () => false, prepare, commit, abort });
  sw.agentdReported('a');
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  assert.deepEqual([sw.current, now.saved], ['b', 'b']);
});

test('one switch tells its view a few times, switching first and settled last', async () => {
  const { sw } = setup({ renderable: () => false });
  sw.agentdReported('a');
  await settle(20);
  const told: boolean[] = [];
  sw.onChange = (view) => { told.push(view.switching); };
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  await settle(20);
  assert.deepEqual([told[0], told.at(-1), told.length <= 4], [true, false, true], String(told));
});

test('an agentd whose character could not be read is brought onto the current one', async () => {
  const { sw, now } = setup();
  sw.avatar({ kind: 'current', id: 'a' });
  await sw.agentdReady();
  await settle(20);
  assert.equal(now.agentd, 'a');
});
