// Whatever the user and the renderer do, in whatever order, the shell's record of the user's play is what the renderer
// plays once every answer is in: the page's playing action and its stop, the setlist's state, 舞蹈 off and agentd's
// user-play hold. Runs seeded sequences of page operations and renderer answers against a renderer that answers each
// `play_action` in order when the sequence says so.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import type { C3Message } from '../src/common/c3.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { registry } from '../src/main/ops/index.ts';
import { HostLink, LINK_TIMING } from '../src/main/renderer/link.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { opsContext } from './ops-context.ts';
import { settle, sleep, until } from './wait.ts';

const WAITS_OUT = "play_action's busy window";
const row = (id: string) => ({ id, name: id, section: 'idle', duration: 10, trigger: '', required_reason: null, missing: null });

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The renderer: plays one action at a time, answers each `play_action` in order when told, and stops the play a
 *  `stop_action` names at once. A `stop_action` of a `mark-` id is the test's marker: answered with a `completed` of it. */
class Stage {
  a: FakeAvatar | null = null;
  plays: C3Message[] = [];
  lists = 0;
  playing: { playId: string; id: string; loop: boolean } | null = null;
  lastBusy = 0;
  /** Each `play_id` she was sent, the newest new one, and the ones sent again after a newer play was sent. */
  seen = new Set<string>();
  newest: string | null = null;
  stale: string[] = [];
  rng: () => number = Math.random;

  attach(a: FakeAvatar): void {
    this.a = a;
    this.plays = [];
    this.lists = 0;
    this.playing = null;
    a.onReceive = (m) => {
      if (m.type === 'get_actions') this.lists += 1;
      if (m.type === 'play_action') {
        const playId = m.play_id as string;
        if (!this.seen.has(playId)) this.newest = playId;
        else if (playId !== this.newest) this.stale.push(`${m.id as string} ${playId}`);
        this.seen.add(playId);
        this.plays.push(m);
      }
      if (m.type !== 'stop_action') return;
      const playId = m.play_id as string;
      if (playId.startsWith('mark-')) return a.send({ type: 'action_played', play_id: playId, id: 'mark', phase: 'completed', reason: null });
      if (this.playing?.playId !== playId) return;
      a.send({ type: 'action_played', play_id: playId, id: this.playing.id, phase: 'interrupted', reason: 'stopped' });
      this.playing = null;
    };
  }

  answer(how: 'start' | 'busy' | 'reject'): void {
    const m = this.plays.shift();
    if (m === undefined) return;
    const a = this.a!, playId = m.play_id as string, id = m.id as string;
    if (how === 'busy') {
      this.lastBusy = Date.now();
      return a.send({ type: 'action_played', play_id: playId, id, phase: 'rejected', reason: 'busy' });
    }
    if (how === 'reject') return a.send({ type: 'action_played', play_id: playId, id, phase: 'rejected', reason: 'missing' });
    const old = this.playing;
    const superseded = () => {
      if (old) a.send({ type: 'action_played', play_id: old.playId, id: old.id, phase: 'interrupted', reason: 'superseded' });
    };
    // Which of the two receipts comes first is hers to choose.
    const first = this.rng() < 0.5;
    if (first) superseded();
    a.send({ type: 'action_played', play_id: playId, id, phase: 'started', reason: null });
    if (!first) superseded();
    this.playing = { playId, id, loop: m.loop === true };
  }

  complete(): void {
    const p = this.playing;
    if (p === null || p.loop) return;
    this.a!.send({ type: 'action_played', play_id: p.playId, id: p.id, phase: 'completed', reason: null });
    this.playing = null;
  }

  answerLists(): void {
    for (; this.lists > 0; this.lists -= 1) {
      this.a!.send({ type: 'actions', character: 'aster', switches: {}, actions: [row('mmd_a'), row('mmd_b'), row('wave'), row('loop_a')] });
    }
  }
}

type Call = (op: string, ...args: unknown[]) => Promise<unknown>;

test('after any run of plays, stops, setlist steps, 舞蹈 off and renderer answers, the shell records what she plays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'play-state-'));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ plugins: { dance: true }, motion_playlist: { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 } }));
  /** `playing`, as agentd is told. */
  const userPlays: boolean[] = [];
  /** The dances being made, oldest first: mmd_a is made already, mmd_b never. */
  const bakes: { signal: AbortSignal; made(): void; failed(): void }[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, timeScale: WAIT_OUT_SCALE,
    fps: () => ({ userFps: 60, batteryLow: false }), onUserPlay: (playing) => userPlays.push(playing), log: () => {},
    dance: (_character, id, signal) => (id === 'mmd_a' ? '/cache/mmd_a' : id !== 'mmd_b' ? null
      : new Promise((resolve, reject) => bakes.push({ signal, made: () => resolve('/cache/mmd_b'), failed: () => reject(new Error('no bones')) }))) });
  await link.start();
  link.rendererStarted();
  const stage = new Stage();
  let a: FakeAvatar | null = null;
  const marks = new Map<string, () => void>();
  link.on((e) => {
    if (e.kind === 'message' && e.message.type === 'action_played') marks.get(e.message.play_id as string)?.();
  });
  const connect = async () => {
    a = new FakeAvatar(link, { waitsOut: WAITS_OUT });
    stage.attach(a);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.hello !== null && link.currentCharacter === 'aster'));
  };
  const ctx = opsContext(dir, { avatar: link, dances: { list: async () => ({ entries: [{ id: 'mmd_a', failed: {} }, { id: 'mmd_b', failed: {} }] }), ahead: () => {}, stop: () => {} } as unknown as OpsContext['dances'] });
  const ops = registry(ctx), ringOps = registry({ ...ctx, surface: 'stack' });
  const page = new PageSession(() => {});
  /** The main window's ops, and the desktop's over the same link. */
  const call: Call = async (op, ...args) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  const reported: string[] = [];
  const ring: Call = async (op, ...args) => {
    const reply = await handle('stack', { mainFrame: true, origin: ORIGIN }, { op, args }, ringOps, page, (_, e) => reported.push(e.code));
    assert.ok(reply.ok || reply.error.code !== 'op_not_allowed', op);
    return reply.ok ? reply.value : { error: reply.error };
  };

  let marker = 0;
  /** Every line sent before it has reached the other end, both ways. */
  const sync = async () => {
    await settle(2);
    const id = `mark-${++marker}`;
    const back = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000);
      marks.set(id, () => { clearTimeout(timer); resolve(true); });
    });
    if (link.hello === null || !link.send({ v: 1, type: 'stop_action', play_id: id })) return;
    assert.ok(await back, 'the marker came back');
    marks.delete(id);
  };
  /** Answers every play and list she was asked for, without `busy`, until nothing more comes. */
  const drain = async (rng: () => number) => {
    for (let i = 0; i < 200; i += 1) {
      await sync();
      if (stage.lists > 0) stage.answerLists();
      else if (bakes.length > 0) bakes.shift()![rng() < 0.8 ? 'made' : 'failed']();
      else if (stage.plays.length > 0) stage.answer(rng() < 0.7 ? 'start' : 'reject');
      else if (Date.now() - stage.lastBusy < LINK_TIMING.playRetry * 1000 * WAIT_OUT_SCALE + 40) await sleep(10);
      else return;
    }
    assert.fail('the plays did not settle');
  };

  const trace: string[] = [];
  try {
    await connect();
    const making = ring('avatar.playAction', 'mmd_b', 1);
    await sync();
    const pending = bakes.shift()!;
    // A play from another surface may reach the shell after the switch was turned off.
    await call('settings.save', { 'plugins.dance': false });
    assert.ok(pending.signal.aborted);
    const single = ring('avatar.playAction', 'mmd_b', 1);
    const late = await ring('avatar.playPlaylist');
    await sync();
    assert.deepEqual([bakes.length, stage.plays.length, reported], [0, 0, []]);
    for (const reply of [await making, await single, late]) assert.equal((reply as { error: { code: string } }).error.code, 'plugin_off');
    await call('settings.save', { 'plugins.dance': true });
    for (let seed = 1; seed <= 12; seed += 1) {
      const rng = random(seed);
      stage.rng = rng;
      trace.length = 0;
      /** 舞蹈 turned off, or the setlist stopped, with no play of a dance or start of the list since; the pages offer
       *  dances and the setlist only while 舞蹈 is on. */
      let danceOff = false, listStopped = false, dance = true;
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
      /** Every answer in: the shell records what she plays, the setlist shown playing plays, and nothing plays that a stop
       *  or 舞蹈 off ended. */
      const check = async () => {
        await drain(rng);
        const why = `seed ${seed}: ${trace.join(', ')}`;
        const plays = stage.playing;
        assert.deepEqual(stage.stale, [], `a play is not sent again once a newer one was; ${why}`);
        assert.equal(link.playingAction, plays?.id ?? null, `the page shows what she plays; ${why}`);
        assert.equal(userPlays.at(-1) ?? false, plays !== null, `agentd keeps her body given up exactly while a user play plays; ${why}`);
        const list = await call('avatar.playlistState') as { playing: boolean; id: string | null };
        if (list.playing) assert.equal(plays?.id, list.id, `a setlist shown playing plays; ${why}`);
        if (listStopped) assert.equal(list.playing, false, `a stopped setlist stays stopped; ${why}`);
        if (danceOff) assert.ok(!plays?.id.startsWith('mmd_'), `no dance plays after 舞蹈 off; ${why}`);
        return why;
      };
      for (let step = 1; step <= 24; step += 1) {
        const r = rng();
        if (r < 0.22) {
          const id = pick(dance ? ['mmd_a', 'mmd_b', 'wave', 'loop_a'] : ['wave', 'loop_a']), loop = id !== 'wave' && rng() < 0.6;
          trace.push(`play ${id}${loop ? ' loop' : ''}`);
          if (id.startsWith('mmd_')) danceOff = false;
          void (rng() < 0.5 ? call : ring)('avatar.playAction', id, 1, { loop });
        } else if (r < 0.29 && dance) {
          const from = pick([{ start: 0 }, { start: 1 }, { resume: true }, undefined]);
          trace.push(`setlist from ${JSON.stringify(from)}`);
          danceOff = false;
          listStopped = false;
          void (rng() < 0.5 ? call : ring)('avatar.playPlaylist', ...(from ? [from] : []));
        } else if (r < 0.37) {
          trace.push('stop');
          await call('avatar.stopAction');
        } else if (r < 0.41) {
          trace.push('stop setlist');
          listStopped = true;
          await call('avatar.stopPlaylist');
        } else if (r < 0.47) {
          dance = !dance;
          trace.push(`dance ${dance ? 'on' : 'off'}`);
          if (!dance) danceOff = true;
          await call('settings.save', { 'plugins.dance': dance });
        } else if (r < 0.62) {
          trace.push('she starts the oldest');
          stage.answer('start');
        } else if (r < 0.74) {
          trace.push('she answers the oldest busy');
          stage.answer('busy');
        } else if (r < 0.79) {
          trace.push('she refuses the oldest');
          stage.answer('reject');
        } else if (r < 0.87) {
          trace.push('her play completes');
          stage.complete();
        } else if (r < 0.91) {
          trace.push('the oldest dance is made');
          bakes.shift()?.made();
        } else if (r < 0.96) {
          trace.push('her renderer restarts');
          a!.close();
          assert.ok(await until(2, () => link.hello === null));
          await connect();
        } else {
          trace.push('a moment passes');
          await sleep(5);
        }
        await sync();
        if (step % 4 === 0) await check();
      }
      const why = await check();
      if (link.playingAction !== null) {
        await call('avatar.stopAction');
        await drain(rng);
        assert.equal(stage.playing, null, `the stop stopped what the page showed; ${why}`);
        assert.equal(link.playingAction, null, why);
        assert.equal(userPlays.at(-1), false, why);
      }
      await call('avatar.stopPlaylist');
      await call('settings.save', { 'plugins.dance': true });
      await drain(rng);
    }
  } finally {
    (a as FakeAvatar | null)?.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
