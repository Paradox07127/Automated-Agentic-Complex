// CharacterSwitch and agentd: a refused POST /character is tried again while agentd runs,
// and prepare's same_character means agentd's half of the switch is already done.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdSwitchPorts, CharacterSwitch, type SetResult, type SwitchPorts } from '../src/common/switch.ts';
import { settle } from './wait.ts';


function setup(over: Partial<SwitchPorts> = {}) {
  const ports: SwitchPorts = {
    agentdRunning: () => true,
    prepare: async (id) => ({ kind: 'prepared', switchId: id }),
    commit: async () => ({ kind: 'committed' }),
    abort: async () => ({ kind: 'aborted' }),
    setAgentdCharacter: async () => ({ kind: 'changed', changed: true }),
    readAgentd: async () => null,
    setCharacter: () => true, restartAvatar: () => {}, persist: () => {}, renderable: () => true, known: () => true, log: () => {},
    ...over,
  };
  return new CharacterSwitch(ports);
}

const refused: SetResult = { kind: 'rejected', status: 409, reason: 'switching' };

test('a refused POST /character is posted again after the backoff with no other event, onto the current character', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posts: string[] = [];
  let refusals = 1;
  const sw = setup({ setAgentdCharacter: async (id) => { posts.push(id); return refusals-- > 0 ? refused : { kind: 'changed', changed: true }; } });
  sw.avatar({ kind: 'current', id: 'a' });
  sw.agentdReported('z');
  await settle(20);
  assert.deepEqual(posts, ['a']);
  assert.equal(sw.agentd, null);
  t.mock.timers.tick(sw.agentdRetry * 1000);
  await settle(20);
  assert.deepEqual(posts, ['a', 'a']);
  assert.equal(sw.agentd, 'a');
  t.mock.timers.tick(sw.agentdRetryMax * 1000);
  await settle(20);
  assert.deepEqual(posts, ['a', 'a'], 'nothing more once agentd took it');
});

test('the retry backs off up to its cap, stops while agentd is down and ends when agentd reports a character', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let running = true;
  let posts = 0;
  const sw = setup({ agentdRunning: () => running, setAgentdCharacter: async () => { posts++; return refused; } });
  sw.agentdRetry = 1;
  sw.agentdRetryMax = 4;
  sw.avatar({ kind: 'current', id: 'a' });
  sw.agentdReported('z');
  await settle(20);
  const after = async (ms: number) => { t.mock.timers.tick(ms); await settle(20); return posts; };
  assert.equal(posts, 1);
  assert.equal(await after(999), 1);
  assert.equal(await after(1), 2);
  assert.equal(await after(1999), 2);
  assert.equal(await after(1), 3);
  assert.equal(await after(4000), 4);
  assert.equal(await after(4000), 5, 'capped at agentdRetryMax');
  running = false;
  assert.equal(await after(60_000), 5, 'no POST while agentd is down');
  running = true;
  sw.agentdReported('a');
  assert.equal(await after(60_000), 5, 'agentd reported the current character');
});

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

test('prepare\'s same_character: agentd already speaks the target, the avatar switches and nothing is committed', async () => {
  const commits: string[] = [];
  const sw = setup({
    prepare: async () => ({ kind: 'rejected', status: 409, reason: 'same_character' }),
    commit: async (id) => { commits.push(id); return { kind: 'committed' }; },
  });
  sw.avatar({ kind: 'current', id: 'a' });
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.deepEqual(await outcome, { kind: 'switched' });
  assert.equal(sw.current, 'b');
  assert.equal(sw.agentd, 'b');
  assert.equal(sw.failure, null);
  assert.deepEqual(commits, []);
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

test('a renderer that does not know the target (unknown_character) restarts as the target, which then counts as switched', async () => {
  const restarts: string[] = [];
  const commits: string[] = [];
  const sw = setup({ restartAvatar: (id) => { restarts.push(id); }, commit: async (id) => { commits.push(id); return { kind: 'committed' }; } });
  sw.avatar({ kind: 'current', id: 'a' });
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'failed', id: 'b', reason: 'unknown_character' });
  await settle(20);
  assert.deepEqual(restarts, ['b']);
  sw.avatar({ kind: 'current', id: 'b' });
  assert.deepEqual(await outcome, { kind: 'switched' });
  assert.equal(sw.current, 'b');
  assert.deepEqual(commits, ['b']);
});

test('from a text-only character: a renderer that fails before its hello fails the switch at once with its code and detail, logged and recorded as switch_failed', async () => {
  const restarts: string[] = [], aborts: string[] = [], lines: string[] = [], records: unknown[] = [];
  const sw = setup({ restartAvatar: (id) => { restarts.push(id); }, abort: async (id) => { aborts.push(id); return { kind: 'aborted' }; },
    log: (line) => lines.push(line), record: (e) => records.push(e), renderable: (id) => id !== 'a' });
  sw.avatar({ kind: 'current', id: 'a' });
  const began = performance.now();
  const outcome = sw.switchOutcome('b');
  await settle(20);
  assert.deepEqual(restarts, ['b']);
  sw.avatar({ kind: 'failed', id: 'b', reason: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\lib\\b' });
  assert.deepEqual(await outcome, { kind: 'failed', stage: 'avatar', reason: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\lib\\b' });
  assert.ok(performance.now() - began < 5000, 'no wait for the 60 s hello timeout');
  assert.deepEqual(sw.failure, { target: 'b', stage: 'avatar', reason: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\lib\\b' });
  assert.deepEqual([restarts, aborts], [['b', 'a'], ['b']]);
  assert.ok(lines.includes('character switch a -> b failed on the avatar: pack_frame_missing: no vulkan\\frame.bin in C:\\lib\\b hello=none'), lines.join('\n'));
  assert.deepEqual(records, [{ component: 'shell', code: 'switch_failed', message: 'a -> b pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\lib\\b' }]);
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

test('character_change_failed\'s detail and agentd\'s refusal detail reach the outcome, each recorded as switch_failed', async () => {
  const records: unknown[] = [];
  const sw = setup({ record: (e) => records.push(e) });
  sw.avatar({ kind: 'current', id: 'a' });
  const outcome = sw.switchOutcome('b');
  await settle(20);
  sw.avatar({ kind: 'failed', id: 'b', reason: 'load_failed', detail: 'Step(b): missing clip idle' });
  assert.deepEqual(await outcome, { kind: 'failed', stage: 'avatar', reason: 'load_failed', detail: 'Step(b): missing clip idle' });
  const agentd = agentdSwitchPorts({ json: async () => ({ status: 400, body: { error: 'missing_or_escaping_file', detail: 'persona.md: missing' } }) });
  const refused = setup({ prepare: agentd.prepare, record: (e) => records.push(e) });
  refused.avatar({ kind: 'current', id: 'a' });
  assert.deepEqual(await refused.switchOutcome('c'), { kind: 'failed', stage: 'prepare', reason: 'missing_or_escaping_file', detail: 'persona.md: missing' });
  assert.deepEqual(records, [
    { component: 'shell', code: 'switch_failed', message: 'a -> b load_failed', detail: 'Step(b): missing clip idle' },
    { component: 'shell', code: 'switch_failed', message: 'a -> c missing_or_escaping_file', detail: 'persona.md: missing' }]);
});

test('a hello that fell back from the character it was launched with is a failure of that character, logged', () => {
  const lines: string[] = [];
  const sw = setup({ log: (line) => lines.push(line) });
  sw.avatar({ kind: 'current', id: 'a', fallback: { requested: 'b', code: 'invalid_persona_or_lore', detail: 'persona.json: bad json' } });
  assert.equal(sw.current, 'a');
  assert.deepEqual(sw.failure, { target: 'b', stage: 'avatar', reason: 'invalid_persona_or_lore', detail: 'persona.json: bad json' });
  assert.deepEqual(lines, ['character b did not load at launch, a shown instead: invalid_persona_or_lore: persona.json: bad json']);
});

test('emptied: with the last character uninstalled none is current, shown or agentd\'s until a new one says hello', async () => {
  const sw = setup();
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
