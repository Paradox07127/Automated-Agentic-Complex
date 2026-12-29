// What the renderer link reports to agentd (src/main/renderer/reports.ts), against a fake agentd that records each request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { settingRows } from '../src/common/looks.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { settle, until } from './wait.ts';

const LINKS = { think_loop: { hold_seconds: 4 } };

function setup(settings: Record<string, unknown> = {}, holdEdits?: Promise<void>) {
  const calls: [string, unknown][] = [], state = { running: true, lost: 0, settings, switches: { wave: false } as Record<string, boolean>, link: null as HostLink | null, hidden: [] as string[], body: 'aster' };
  const shown: [string, Record<string, boolean>][] = [];
  const reports = rendererReports({
    agentd: { request: async (_method, path, json) => {
      calls.push([path, json]);
      if (state.lost > 0 && state.lost--) throw new Error('connection dropped');
      const edits = path.startsWith('/behavior/motion_edits');
      const body = Buffer.from(JSON.stringify(edits ? { switches: state.switches, links: LINKS, motion_overrides: { pools: {}, blend_in: { nod: 0.5 } } } : {}));
      if (edits && holdEdits) await holdEdits;
      return { status: 200, body };
    } },
    agentdRunning: () => state.running, withBodyState: (put) => put(null), settings: () => state.settings, weaponHidden: () => state.hidden.includes('weapon'), log: () => {},
    dressed: () => state.body,
    motionEdits: (character, edits) => {
      shown.push([character, edits.switches]);
      state.link?.saveMotionEdits(character, edits);
    },
  });
  reports.agentdCharacter('aster');
  return { reports, state, shown, posted: (path: string) => calls.filter((c) => c[0] === path).map((c) => c[1]) };
}

test('the bubble plays from a clause\'s start, and ends or stops with it, also when the link is lost', () => {
  const { reports } = setup();
  const clause = (speech_id: string, state: 'started' | 'ended' | 'interrupted' | 'failed', utterance_id?: string) =>
    reports.options.onPlayback({ speech_id, clause_id: 'c', state, sample: 0, rate: 48000, ...(utterance_id !== undefined && { utterance_id }) });
  clause('0', 'started', 'u1');
  assert.deepEqual(reports.playback(), { u1: 'playing' });
  clause('0', 'ended', 'u1');
  assert.deepEqual(reports.playback(), { u1: 'ended' });
  clause('1', 'started', 'u1');
  // The link's connection_lost receipt has no utterance_id.
  clause('1', 'interrupted');
  clause('2', 'started', 'u2');
  clause('2', 'failed', 'u2');
  assert.deepEqual(reports.playback(), { u1: 'stopped', u2: 'stopped' });
});

test('late speech replies cannot move the camera after a stop, a new line or a change of renderer', async () => {
  const pending: ((own: boolean) => void)[] = [];
  let near = false;
  const reports = rendererReports({
    agentd: { request: () => new Promise((resolve) => pending.push((own) => resolve({ status: 200, body: Buffer.from(JSON.stringify({ own })) }))) },
    agentdRunning: () => false, withBodyState: (put) => put(null), settings: () => ({}), weaponHidden: () => false, log: () => {},
    dressed: (c) => c, motionEdits: () => {}, ownLine: (speaking) => { near = speaking; },
  });
  const play = (speech_id: string, state: 'started' | 'ended') => {
    reports.options.onPlayback({ speech_id, clause_id: 'c', state, sample: 0, rate: 48000 });
    const answer = pending.shift()!;
    return (own: boolean) => { answer(own); return settle(); };
  };
  const first = play('one', 'started');
  await play('one', 'ended')(false);
  await first(true);
  assert.equal(near, false, 'already over');
  const older = play('two', 'started');
  await play('three', 'started')(true);
  await older(false);
  await play('two', 'ended')(false);
  assert.equal(near, true, 'still speaking');
  await play('three', 'ended')(false);
  assert.equal(near, false);
  for (const reset of [
    () => reports.linkEvent({ kind: 'lost', reason: 'EOF' }),
    () => reports.linkEvent({ kind: 'character', event: { kind: 'changed', id: 'other' } }),
    () => reports.agentdReady(),
    () => reports.visibility(true, 'user'),
  ]) {
    const delayed = play('before', 'started');
    reset();
    reports.visibility(false, 'user');
    await delayed(true);
    assert.equal(near, false);
  }
  reports.visibility(true, 'user');
  const hidden = play('hidden', 'started');
  reports.visibility(false, 'user');
  await hidden(true);
  assert.equal(near, false);
});

test('agentd hears whether she is shown at each change while it runs, and when it starts, again when that is lost and her renderer went meanwhile', async () => {
  const { reports, state, posted } = setup();
  state.running = false;
  reports.visibility(true, 'user');
  state.running = true;
  state.lost = 1;
  reports.agentdReady();
  assert.ok(await until(1, () => posted('/avatar/visibility').length === 1));
  reports.linkEvent({ kind: 'lost' } as Parameters<typeof reports.linkEvent>[0]);
  assert.ok(await until(1, () => posted('/avatar/visibility').length === 2));
  reports.visibility(false, 'capture_end');
  assert.ok(await until(1, () => posted('/avatar/visibility').length === 3));
  const rest = { dock_open: false, weapon_hidden: false }, hidden = { visible: false, reason: 'user', ...rest };
  assert.deepEqual(posted('/avatar/visibility'), [hidden, hidden, { visible: true, reason: 'capture_end', ...rest }]);
  reports.visibility(true, 'user');
  reports.linkEvent({ kind: 'lost', reason: 'EOF' });
  reports.visibility(false, 'user');
  await settle();
  assert.deepEqual(posted('/avatar/visibility').slice(-2), [hidden, { ...hidden, visible: true }], 'a queued hide must reach agentd before show');
});

test('agentd hears that her weapon is hidden when the switch changes, and not again when it does not', async () => {
  const { reports, state, posted } = setup();
  const layers = (hidden: string[]) => {
    state.hidden = hidden;
    reports.linkEvent({ kind: 'layers', event: { kind: 'changed', hidden } });
  };
  const sent = () => posted('/avatar/visibility').map((b) => (b as { weapon_hidden: boolean }).weapon_hidden);
  layers(['weapon']);
  assert.ok(await until(1, () => sent().length === 1));
  layers(['weapon']);
  layers([]);
  assert.ok(await until(1, () => sent().length === 2));
  assert.deepEqual(sent(), [true, false]);
});

test('agentd hears what she can do again once she has loaded her package again, also when that is the same', async () => {
  const { reports, state, posted } = setup();
  const puts = () => posted('/behavior/capabilities');
  const list = (perform: boolean) => reports.linkEvent({ kind: 'message', message: { v: 1, type: 'actions', character: 'aster', actions: [], switches: {}, behavior_capabilities: { perform } } });
  state.running = false; // an import can start the renderer while agentd is still restarting
  list(true);
  await settle();
  assert.deepEqual(puts(), []);
  state.running = true;
  reports.agentdReady();
  await settle();
  // The new process can still be loading another character. Neither request belongs to her.
  assert.deepEqual([puts(), posted('/behavior/motion_edits?character_id=aster')], [[], []]);
  reports.agentdCharacter('aster');
  assert.ok(await until(1, () => puts().length === 1));
  assert.equal(posted('/behavior/motion_edits?character_id=aster').length, 1);
  reports.linkEvent({ kind: 'character', event: { kind: 'changed', id: 'aster' } });
  assert.ok(await until(1, () => puts().length === 2));
  assert.deepEqual(puts()[1], puts()[0]);
  // In another body she has that one's motions: agentd hears of it with its own list only.
  state.body = 'robe';
  reports.linkEvent({ kind: 'character', event: { kind: 'changed', id: 'aster' } });
  list(false);
  assert.ok(await until(1, () => puts().length === 3));
  assert.deepEqual(puts().map((p) => { const { character_id, body_id, capabilities } = p as { character_id: string; body_id: string; capabilities: { perform: boolean } }; return [character_id, body_id, capabilities.perform]; }),
    [['aster', 'aster', true], ['aster', 'aster', true], ['aster', 'robe', false]]);
});

test('only the current motion list and service can put edits on the renderer', async () => {
  for (const change of ['restart', 'reload', 'switch']) {
    const release = Promise.withResolvers<void>();
    const { reports, state, shown, posted } = setup({}, release.promise);
    const list = (character: string) => reports.linkEvent({ kind: 'message', message: { v: 1, type: 'actions', character, actions: [], switches: {} } });
    list('aster');
    await settle();
    state.switches = { wave: true };
    const next = change === 'switch' ? 'iris' : 'aster';
    if (change === 'restart') reports.agentdReady();
    else list(next);
    release.resolve();
    await settle();
    if (change !== 'reload') {
      assert.deepEqual(shown, [], change);
      assert.equal(posted(`/behavior/motion_edits?character_id=${next}`).length, change === 'restart' ? 1 : 0);
      reports.agentdCharacter(next);
      await settle();
    }
    assert.deepEqual(shown, [[next, { wave: true }]], change);
  }
});

test('her motion edits are asked of agentd with each list and go to the renderer, her switches beside the settings; a stopped speech and one cut by a lost link reach agentd', async () => {
  const { reports, state, shown, posted } = setup({ look_at_cursor: false });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {},
    remembered: { hiddenLayers: () => null, modSettings: () => ({}), switches: () => settingRows(state.settings) }, ...reports.options });
  state.link = link;
  link.on(reports.linkEvent);
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    for (const [n, wave] of [false, true].entries()) {
      state.switches = { wave, a_chain: false };
      a.send({ type: 'actions', character: 'aster', actions: [], switches: { wave: true, look_cursor: true, drag_sway: true } });
      assert.ok(await until(2, () => shown.length === n + 1));
      assert.deepEqual([posted('/behavior/motion_edits?character_id=aster').length, shown[n]], [n + 1, ['aster', state.switches]]);
      assert.ok(await until(2, () => a.got.filter((m) => m.type === 'set_motion_overrides').length === n + 1));
      const { links, blend_in } = a.last('set_motion_overrides')! as unknown as { links: unknown; blend_in: unknown };
      assert.deepEqual([links, blend_in], [LINKS, { nod: 0.5 }]);
      const drawn = JSON.stringify({ wave, look_cursor: false, drag_sway: true });
      assert.ok(await until(2, () => JSON.stringify(a.last('set_action_switches')?.switches) === drawn), 'she keeps the setting and is told no chains');
    }

    a.send({ type: 'speech_cancelled', speech_id: 's0', reason: 'playback_failed' });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => posted('/speech/playback').length === 1));
    assert.deepEqual(posted('/speech/cancel'), [{ reason: 'error', speech_id: 's0' }]);
    a.close();
    assert.ok(await until(1, () => posted('/speech/playback').length === 2));
    assert.deepEqual(posted('/speech/playback')[1], { speech_id: 's1', clause_id: 'c0', state: 'interrupted', reason: 'connection_lost', sample: 0, rate: 48000 });
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
