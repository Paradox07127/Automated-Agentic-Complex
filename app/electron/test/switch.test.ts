import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ErrorInput } from '../src/common/error-record.ts';
import { CharacterSwitch, type SwitchPorts } from '../src/common/switch.ts';
import { settle } from './wait.ts';

/** agentd and the renderer as the switch drives them; `saved` is the character the next launch starts as. */
function setup(over: Partial<SwitchPorts> = {}) {
  const now = { agentd: null as string | null, renderer: null as string | null, saved: null as string | null };
  const sw = new CharacterSwitch({
    agentdRunning: () => true,
    setAgentdCharacter: async (id) => { now.agentd = id; return { kind: 'changed' }; },
    readAgentd: async () => null, setCharacter: () => false, prepareCharacter: () => {}, restartAvatar: (id) => { now.renderer = id; }, persist: (id) => { now.saved = id; return true; }, remembered: () => now.saved,
    restartAgentd: () => {}, passOver: (id) => id, renderable: () => true, known: () => true, log: () => {}, record: () => {}, ...over,
  });
  return { sw, now };
}

test('a renderer that does not come up as the chosen character ends the switch as a timeout or with why, and the old one stays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const records: ErrorInput[] = [], record = (r: ErrorInput) => { records.push(r); };
  const { sw, now } = setup({ renderable: (id) => id !== 'a', record });
  sw.avatar({ kind: 'current', id: 'a' });
  const failed = (outcome: object) => assert.deepEqual([(outcome as { reason: string }).reason, sw.current, now.saved, now.renderer], [expected, 'a', 'a', 'a']);
  let expected = 'switch_timeout';
  const waiting = sw.switchOutcome('b');
  t.mock.timers.tick(60_000);
  failed(await waiting);
  expected = 'load_failed';
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'current', id: 'a', fallback: { requested: 'b', code: 'load_failed' } });
  failed(await outcome);
  const live = setup({ record, setCharacter: () => true });
  live.sw.avatar({ kind: 'current', id: 'a' });
  const asked = live.sw.switchOutcome('b');
  await settle(20);
  live.sw.avatar({ kind: 'failed', id: 'b', reason: 'switch_timeout' });
  await asked;
  assert.deepEqual(records.map((r) => r.stage), ['hello', 'hello', 'waiting_for_reply']);
});

test('with no renderer linked a choice is saved and started, and agentd follows her hello; a text-only one is current at once', async () => {
  const { sw, now } = setup({ renderable: (id) => id !== 't' });
  sw.agentdReported('a');
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  assert.deepEqual([now, sw.current], [{ agentd: null, renderer: 'b', saved: 'b' }, null]);
  sw.avatar({ kind: 'current', id: 'b' });
  await settle(20);
  assert.deepEqual([now.agentd, sw.current, sw.view.shown], ['b', 'b', 'b']);
  sw.avatarLost();
  assert.deepEqual([sw.current, sw.view.shown], ['b', null], 'nothing shows her until the next hello');
  const text = setup({ renderable: () => false });
  await text.sw.switchOutcome('t');
  assert.equal(text.sw.current, 't');
});

test('a choice that cannot be remembered starts nothing and says so', async () => {
  let started = 0;
  const { sw } = setup({ persist: () => false, restartAvatar: () => { started++; } });
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'failed', stage: 'avatar', reason: 'role_not_saved' });
  sw.avatar({ kind: 'current', id: 'a' });
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'failed', stage: 'avatar', reason: 'role_not_saved' });
  assert.deepEqual([sw.current, started], ['a', 0]);
});

test('a choice that fails while a stand-in shows leaves the remembered one', async () => {
  const { sw, now } = setup({ passOver: () => 's' });
  now.saved = 'd';
  sw.avatar({ kind: 'current', id: 's', fallback: { requested: 'd', code: 'pack_rejected' } });
  sw.agentdReported('s');
  await settle(20);
  const outcome = sw.switchOutcome('x');
  await settle(20);
  sw.avatar({ kind: 'failed', id: 'x', reason: 'load_failed' });
  assert.equal((await outcome).kind, 'failed');
  assert.deepEqual([now.saved, now.renderer], ['d', 's']);
});

test('a package operation keeps every other choice out until it ends, and a character agentd does not load goes back to the one before', async () => {
  const { sw, now } = setup({ renderable: () => false, setAgentdCharacter: async (id) => id === 'b' ? { kind: 'rejected', status: 400, reason: 'invalid_persona_or_lore' } : { kind: 'changed', changed: false } });
  sw.agentdReported('a');
  await sw.hold(async (switchTo) => {
    await assert.rejects(sw.hold(async () => assert.fail('held')), { code: 'busy' });
    assert.equal((await sw.switchOutcome('c')).kind, 'failed');
    assert.deepEqual(await switchTo('b'), { kind: 'failed', stage: 'commit', reason: 'invalid_persona_or_lore' });
    assert.deepEqual([sw.current, now.saved, sw.held], ['a', 'a', true]);
  });
  await assert.rejects(sw.hold(async () => { throw new Error('tool'); }), /tool/);
  assert.equal(sw.held, false);
});

test('a character chosen while agentd was away that agentd does not load is told, and the picture goes back to the one agentd speaks as', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [];
  let up = false;
  const { sw, now } = setup({ agentdRunning: () => up, readAgentd: async () => ({ character: 'a' }),
    setCharacter: (id) => { now.renderer = id; queueMicrotask(() => sw.avatar({ kind: 'changed', id })); return true; },
    setAgentdCharacter: async (id) => { asked.push(id); return { kind: 'rejected', status: 400, reason: 'invalid_persona_or_lore' }; } });
  sw.avatar({ kind: 'current', id: 'a' });
  assert.deepEqual(await sw.switchOutcome('b'), { kind: 'switched' });
  up = true;
  await sw.agentdReady();
  await settle(20);
  assert.deepEqual([now.renderer, sw.current, now.saved, sw.failure], ['a', 'a', 'a', { target: 'b', stage: 'commit', reason: 'invalid_persona_or_lore' }]);
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(asked, ['b']);
});

test('a hold that may wait runs after the switch and the holds before it, one at a time, and one stopped meanwhile never runs', async () => {
  const { sw } = setup({ setCharacter: () => true }), ran: string[] = [], stop = new AbortController(), wait = new AbortController().signal;
  sw.avatar({ kind: 'current', id: 'a' });
  const switching = sw.switchOutcome('b');
  const step = (name: string, signal: AbortSignal) => sw.hold(async () => { ran.push(`${name} ${sw.current}`); await settle(3); ran.push(name); }, signal);
  const waiting = [step('one', wait), step('two', wait)], stopped = assert.rejects(step('three', stop.signal), { code: 'busy' });
  await settle(20);
  assert.deepEqual(ran, []);
  stop.abort();
  await stopped;
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.equal((await switching).kind, 'switched');
  await Promise.all(waiting);
  assert.deepEqual([ran, sw.held], [['one b', 'one', 'two b', 'two'], false]);
});

test('a hold that may not wait still runs, after she has loaded her changed package', async () => {
  const { sw } = setup({ setCharacter: () => true });
  sw.avatar({ kind: 'current', id: 'a' });
  const loading = sw.reload(), ran: boolean[] = [];
  const held = sw.hold(async () => { ran.push(sw.busy); });
  await settle(20);
  assert.deepEqual(ran, []);
  sw.avatar({ kind: 'changed', id: 'a' });
  await Promise.all([loading, held]);
  assert.deepEqual(ran, [false]);
});

test('agentd keeps speaking as the old character until the new one stands, and one it refuses for the moment is asked again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [];
  let up = true;
  const { sw } = setup({ setCharacter: () => true, agentdRunning: () => up,
    setAgentdCharacter: async (id) => { asked.push(id); return asked.length === 1 ? { kind: 'failed', reason: 'socket hang up' } : { kind: 'changed' }; } });
  sw.avatar({ kind: 'current', id: 'a' });
  sw.agentdReported('a');
  const failing = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'failed', id: 'b', reason: 'load_failed' });
  assert.deepEqual(await failing, { kind: 'failed', stage: 'avatar', reason: 'load_failed' });
  const outcome = sw.switchOutcome('b');
  await settle(20);
  assert.deepEqual(asked, []);
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.deepEqual([await outcome, sw.current, sw.view.agentd], [{ kind: 'switched' }, 'b', null]);
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(sw.view.agentd, 'b');
  up = false;
  const down = sw.switchOutcome('c');
  await settle(20);
  sw.avatar({ kind: 'changed', id: 'c' });
  assert.deepEqual([await down, asked], [{ kind: 'switched' }, ['b', 'b']]);
});

test('a start character that does not load gives way to one that does, whoever finds it, and stays the one remembered', async () => {
  for (const [others, byAgentd] of [['b', true], ['b', false], ['', true], ['', false]] as const) {
    const started: string[] = [], broken = new Set<string>();
    const { sw, now } = setup({
      readAgentd: async () => (broken.has('a') || !byAgentd ? { character: 'b' } : { character: null, notLoaded: { id: 'a', code: 'invalid_persona_or_lore' } }),
      restartAgentd: () => started.push('agentd'), restartAvatar: (id) => started.push(`renderer ${id}`),
      passOver: (id) => (broken.add(id), others) });
    if (byAgentd) sw.avatar({ kind: 'current', id: 'a' });
    if (byAgentd) await sw.agentdReady();
    else for (let i = 0; i < 2; i++) sw.avatar({ kind: 'failed', id: 'a', reason: 'load_failed' });
    // Without another one she is taken off the screen when agentd has no one to speak as; a renderer that failed shows nothing already.
    assert.deepEqual(started, byAgentd ? (others === '' ? ['renderer '] : ['agentd', 'renderer b']) : others === '' ? [] : ['renderer b']);
    assert.equal(now.saved, null);
    assert.equal(sw.view.failure?.target, 'a');
    if (others === '') continue;
    await sw.agentdReady();
    sw.avatar({ kind: 'current', id: 'b' });
    assert.equal(sw.current, 'b');
    // Repaired: an ordinary switch.
    const back = sw.switchOutcome('a');
    await settle(20);
    sw.avatar({ kind: 'current', id: 'a' });
    assert.deepEqual([await back, now.agentd, now.saved], [{ kind: 'switched' }, 'a', 'a']);
  }
});

test('an agentd whose character could not be read is brought onto the current one', async () => {
  const { sw, now } = setup();
  sw.avatar({ kind: 'current', id: 'a' });
  await sw.agentdReady();
  await settle(20);
  assert.equal(now.agentd, 'a');
});

test('a changed package is loaded by the renderer that shows her, and by a new one only when that fails', async () => {
  const sent: [string, boolean][] = [];
  let answer: 'changed' | 'failed' = 'changed', linked = true;
  const { sw, now } = setup({ setCharacter: (id, reload) => {
    sent.push([id, reload]);
    queueMicrotask(() => sw.avatar(answer === 'changed' ? { kind: 'changed', id } : { kind: 'failed', id, reason: 'pack_rejected' }));
    return linked;
  } });
  sw.avatar({ kind: 'current', id: 'a' });
  await sw.reload();
  assert.deepEqual([sent, now.renderer, sw.busy, sw.failure], [[['a', true]], null, false, null]);
  answer = 'failed';
  const again = sw.reload();
  await settle(20);
  assert.deepEqual([now.renderer, sw.busy], ['a', true]);
  sw.avatar({ kind: 'current', id: 'a' });
  await again;
  assert.deepEqual([sw.busy, sw.failure], [false, null]);
  linked = false;
  now.renderer = null;
  await sw.reload();
  assert.equal(now.renderer, 'a', 'a lost renderer is started, and nothing waits for it');
});
