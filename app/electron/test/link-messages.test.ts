// HostLink against a fake renderer on its socket or pipe.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostLink, type LinkOptions } from '../src/main/renderer/link.ts';
import { playChain } from '../src/main/renderer/play-chain.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

/** A second peer reaches only a link that listens: on Windows the link dials the renderer's pipe, one connection at a time. */
const LISTENING_LINK = process.platform === 'win32' ? "only macOS's link listens for connections; on Windows it dials the renderer's pipe" : false;

async function withLink(extra: Partial<LinkOptions>, body: (link: HostLink) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, ...extra });
  await link.start();
  link.rendererStarted();
  try {
    await body(link);
  } finally {
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
async function attach(link: HostLink, hello: Record<string, unknown>, waitsOut?: string): Promise<FakeAvatar> {
  const a = new FakeAvatar(link, { waitsOut });
  a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: [], ...hello });
  assert.ok(await until(2, () => a.last('fps_tier') !== undefined && link.connected), `${a.types()}`);
  return a;
}

test('another peer cannot take the link from a connected renderer; the next renderer is taken once that one is gone', { skip: LISTENING_LINK }, async () => {
  const clicks: unknown[] = [];
  await withLink({ onClick: (c) => clicks.push(c) }, async (link) => {
    const first = await attach(link, { pid: 99 });
    const peer = new FakeAvatar(link);
    let peerClosed = false;
    peer.socket.on('close', () => { peerClosed = true; });
    peer.send({ type: 'hello', role: 'avatar', pid: 100, protocol: 1, character: 'aster', capabilities: [] });
    peer.send({ type: 'click', button: 'left', count: 2, x: 1, y: 1 });
    assert.ok(await until(2, () => peerClosed));
    assert.deepEqual([link.hello?.pid, peer.got, clicks], [99, [], []]);
    first.close();
    assert.ok(await until(2, () => !link.connected));
    (await attach(link, { pid: 101 })).close();
  });
});

test('a renderer that connects again is hidden, paused and dressed as the one before, and agentd gets her capabilities again', async () => {
  const puts: unknown[] = [];
  const reports = rendererReports({ agentd: { request: async (_m, path, json) => {
    if (path === '/behavior/capabilities') puts.push(json);
    return { status: 200, body: Buffer.from('{"switches":{},"links":{},"motion_overrides":{"blend_in":{}}}') };
  } }, agentdRunning: () => true, withBodyState: (put) => put(null), weaponHidden: () => false, settings: () => ({ touch_regions: false }), log: () => {}, companionLog: () => {}, motionEdits: () => {} });
  const remembered = { hiddenLayers: () => null, modSettings: () => ({ default: { tail: 1 } }), switches: () => ({ wave: false }) };
  await withLink({ ...reports.options, remembered }, async (link) => {
    link.on(reports.linkEvent);
    link.setVisible(false);
    for (const pid of [99, 100]) {
      // The second was launched with the arguments of a character it could not load.
      const a = await attach(link, { pid, capabilities: ['touch', 'mod_settings', 'actions'],
        ...(pid === 100 && { fallback: { requested: 'birch', code: 'load_failed' } }) });
      a.send({ type: 'actions', character: 'aster', actions: [], switches: { wave: true }, behavior_capabilities: { short_walk: true } });
      assert.ok(await until(2, () => a.last('set_action_switches') !== undefined), `${a.types()}`);
      assert.equal(a.last('set_visible')!.visible, false);
      assert.equal(a.last('fps_tier')!.tier, 'paused');
      assert.equal(a.last('touch_settings')!.pat, false);
      assert.deepEqual(a.last('set_mod_settings')?.values, pid === 100 ? { tail: 1 } : undefined);
      assert.deepEqual(a.last('set_action_switches')!.switches, { wave: false });
      a.close();
      assert.ok(await until(2, () => !link.connected));
    }
    assert.equal(puts.length, 2);
  });
});

test('the chosen sound output goes to each renderer, and again when it is changed', async () => {
  let device = 'usb';
  await withLink({ soundOutput: () => device }, async (link) => {
    for (const pid of [99, 100]) {
      const a = await attach(link, { pid });
      assert.ok(await until(1, () => a.last('set_audio_output')?.device === device));
      device = '';
      link.soundOutputChanged();
      assert.ok(await until(1, () => a.last('set_audio_output')?.device === ''));
      device = 'usb';
      a.close();
      assert.ok(await until(2, () => !link.connected));
    }
  });
});

test('a message that breaks its definition or whose handling throws is dropped and the link keeps reading; she speaks until the speech ends', async () => {
  await withLink({ onPlayback: (p) => { if (p.speech_id === 'bad') throw new TypeError('not a list'); } }, async (link) => {
    const a = await attach(link, { capabilities: ['playback'] });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0 });
    a.send({ type: 'playback', speech_id: 'bad', clause_id: 'c0', state: 'ended', sample: 0, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => link.speaking));
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'ended', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => !link.speaking));
    a.close();
  });
});

const CAPABILITIES = ['ack', 'actions', 'capture', 'motion_overrides', 'render_live'];

test('a capture ends with her reply, her refusal or the lost link', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: CAPABILITIES });
    let seen = 0;
    /** The next message of `type` she gets. */
    const next = async (type: string) => {
      const of = () => a.got.slice(seen).findIndex((m) => m.type === type);
      assert.ok(await until(1, () => of() >= 0), type);
      seen += of() + 1;
      return a.got[seen - 1]!.req;
    };
    const shot = link.capture(), shotReq = await next('capture');
    a.send({ type: 'ack', req: shotReq, ok: true });
    a.send({ type: 'captured', req: shotReq, file: 'a.png', width: 1080, height: 1920 });
    assert.deepEqual(await shot, { file: 'a.png', width: 1080, height: 1920 });
    const busy = link.capture();
    a.send({ type: 'ack', req: await next('capture'), ok: false, error: 'busy' });
    await assert.rejects(busy, { code: 'busy' });

    const lost: unknown[] = [];
    link.sendSetRender({ facing: 'front' }, (r) => lost.push(r));
    const shotLost = link.capture();
    a.close();
    await assert.rejects(shotLost, { code: 'failed' });
    assert.deepEqual(lost, [{ ok: false, reason: 'disconnected' }]);
  });
});

test('all the page waits for ends at once when the link is lost: a play, her list, a save, a switch of character, look and layers', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['ack', 'actions', 'layers'] }), failed: string[] = [];
    link.on((e) => { if ((e.kind === 'character' || e.kind === 'appearance' || e.kind === 'layers') && e.event.kind === 'failed') failed.push(`${e.kind} ${e.event.reason}`); });
    const waiting = { play: link.playAction('aster', 'wave', 1, false), list: link.actions('aster'), save: link.saveSwitches('aster', { wave: false }) };
    for (const [name, p] of Object.entries(waiting)) p.catch((e: Error) => failed.push(`${name} ${e.message}`));
    link.sendSetCharacter('birch', null);
    link.sendSetAppearance('summer');
    link.sendSetLayers(['coat']);
    a.close();
    assert.ok(await until(2, () => !link.connected));
    await sleep(50);
    assert.deepEqual(failed.sort(), ['appearance connection_lost', 'character connection_lost', 'layers connection_lost',
      ...['list', 'play', 'save'].map((name) => `${name} 与角色的连接已断开`)]);
  });
});

test('quitting reports no failure of a request under way, which would start her again', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: CAPABILITIES }), answers: unknown[] = [];
    link.sendSetRender({ facing: 'front' }, (r) => answers.push(r));
    link.stop();
    a.close();
    assert.deepEqual(answers, []);
  });
});

test('a stop also drops a play she has not started: its request ends, and she is stopped should it start after all', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] });
    const play = link.playAction('aster', 'wave', 1, false).then(() => 'started', (e: { code: string }) => e.code);
    assert.ok(await until(1, () => a.last('play_action') !== undefined));
    const { play_id } = a.last('play_action')!;
    link.stopAction();
    assert.equal(await Promise.race([play, sleep(500)]), 'stopped');
    a.send({ type: 'action_played', play_id, id: 'wave', phase: 'started', reason: null });
    assert.ok(await until(1, () => a.last('stop_action')?.play_id === play_id));
    a.close();
  });
});

test('a renderer of another contract is not taken, nor anything it says before a hello', async () => {
  const clicks: unknown[] = [];
  await withLink({ onClick: (c) => clicks.push(c) }, async (link) => {
    const a = new FakeAvatar(link), hello = { type: 'hello', role: 'avatar', pid: 99, character: 'aster', capabilities: [] };
    a.send({ type: 'click', button: 'left', count: 2, x: 1, y: 1 });
    a.send({ ...hello, pid: 98, protocol: 2 });
    a.send({ ...hello, protocol: 1 });
    assert.ok(await until(2, () => link.connected));
    assert.deepEqual([link.hello?.pid, clicks], [99, []]);
    a.close();
  });
});

/** Where the socket's folder is macOS's alone. */
const SOCKET_FOLDER = process.platform === 'win32' ? 'the pipe has no folder' : false;

test('the socket\'s folder is the user\'s alone: one open to others is closed, a link to another folder is refused', { skip: SOCKET_FOLDER }, async () => {
  for (const linked of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'l-')), run = join(dir, 'run');
    if (linked) {
      mkdirSync(join(dir, 'other'));
      symlinkSync(join(dir, 'other'), run);
    } else mkdirSync(run, { mode: 0o755 });
    const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
    try {
      await link.start();
      assert.equal(link.listening, !linked);
      if (!linked) assert.equal(statSync(run).mode & 0o777, 0o700);
    } finally {
      link.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('an answer that comes late or out of turn ends only the request it names', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['ack', 'layers'] });
    const first = link.sendSetLayers(['coat']), second = link.sendSetLayers([]);
    assert.ok(await until(1, () => a.last('set_layers')?.hidden !== undefined && a.got.filter((m) => m.type === 'set_layers').length === 2));
    const [one, two] = a.got.filter((m) => m.type === 'set_layers').map((m) => m.req);
    a.send({ type: 'layers_change_failed', req: one, hidden: ['coat'], reason: 'superseded' });
    assert.equal(await first, 'superseded');
    assert.equal(link.layersSwitching, true, 'the second is still open');
    a.send({ type: 'layers_changed', req: two, hidden: [] });
    assert.equal(await second, null);
  });
});

test('requests she never answers end as timeouts, a character switch too', async () => {
  await withLink({ timeScale: WAIT_OUT_SCALE }, async (link) => {
    const a = await attach(link, { capabilities: CAPABILITIES }, 'ack, capture, motion_overrides and set_character');
    await assert.rejects(link.capture(), { code: 'timeout' });
    assert.deepEqual(await new Promise((r) => link.sendSetRender({ outline: 'subtle' }, r)), { ok: false, reason: 'timeout' });
    const failed = new Promise((resolve) => link.on((e) => { if (e.kind === 'character') resolve(e.event); }));
    link.sendSetCharacter('birch', null);
    assert.deepEqual(await failed, { kind: 'failed', id: 'birch', reason: 'switch_timeout' });
    a.close();
  });
});

const FRAME = { type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, scale: 1, window_number: 7 };
const CAPSULES = { type: 'hit_capsules', frame: 1, space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] };
const NONE = { above: [], passThrough: [] };

test('the pointer hits her only where no window covers her or lets it through, not while she is clicked through, and stays on her in a drag', async () => {
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }) }, async (link) => {
    const a = await attach(link, {});
    a.send(FRAME);
    a.send(CAPSULES);
    const hits = async (expected: boolean, why: string) => assert.ok(await until(1, () => a.last('cursor')?.hit === expected), why);
    await hits(true, 'on her');
    assert.deepEqual(a.last('cursor'), { v: 1, type: 'cursor', x: 150, y: 200, inside: true, hit: true });
    link.setHitExclusions({ above: [{ x: 1100, y: 1150, w: 100, h: 100 }], passThrough: [] });
    await hits(false, 'covered');
    link.setHitExclusions({ above: [{ x: 0, y: 0, w: 10, h: 10 }], passThrough: [] });
    await hits(true, 'covered elsewhere');
    link.setHitExclusions({ above: [], passThrough: [{ x: 1150, y: 1200, w: 5, h: 5 }] });
    await hits(false, 'let through');
    link.setHitExclusions(NONE);
    for (const key of ['clickThroughAll', 'actingThrough'] as const) {
      link[key] = true;
      await hits(false, key);
      a.send({ type: 'drag', phase: 'begin' });
      await hits(true, `${key}, dragged`);
      a.send({ type: 'drag', phase: 'end' });
      await hits(false, `${key}, drag ended`);
      link[key] = false;
      await hits(true, `${key} off`);
    }
    a.close();
  });
});

test('a renderer whose heartbeats stop no longer takes the pointer, until they come again', async () => {
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }) }, async (link) => {
    const a = await attach(link, {});
    const beat = () => a.send({ type: 'heartbeat', frames: 1, render: 'idle' });
    a.send(FRAME);
    a.send(CAPSULES);
    let beats = setInterval(beat, 1000);
    try {
      assert.ok(await until(2, () => a.last('cursor')?.hit === true));
      const missed = await until(1.5, () => a.last('cursor')?.hit === false);
      assert.equal(missed, false, 'capsules sent once, a heartbeat every second');
      clearInterval(beats);
      assert.ok(await until(5, () => a.last('cursor')?.hit === false), 'silent');
      beats = setInterval(beat, 1000);
      assert.ok(await until(2, () => a.last('cursor')?.hit === true), 'heard again');
    } finally {
      clearInterval(beats);
    }
    a.close();
  });
});

test('while she takes no clicks her renderer, which tests the pointer too, lets it through everywhere, one that connects then as well', async () => {
  await withLink({}, async (link) => {
    const near = [{ x: 1140, y: 1190, w: 20, h: 20 }];
    const passes = (a: FakeAvatar, x: number, y: number) => ((a.last('pass_through')?.rects ?? []) as typeof near)
      .some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
    for (const key of ['clickThroughAll', 'actingThrough'] as const) {
      const a = await attach(link, {});
      link[key] = true;
      assert.ok(await until(1, () => passes(a, -1920, 0) && passes(a, 5000, 3000)), key);
      link.sendPassThrough(near);
      await sleep(50);
      assert.ok(passes(a, 5000, 3000), `${key}, with a control under her`);
      link[key] = false;
      assert.ok(await until(1, () => passes(a, 1150, 1200) && !passes(a, 5000, 3000)), `${key} off`);
      link[key] = true;
      a.close();
      assert.ok(await until(2, () => !link.connected));
      const next = await attach(link, {});
      assert.ok(await until(1, () => passes(next, 5000, 3000)), `${key}, connected again`);
      link[key] = false;
      next.close();
      assert.ok(await until(2, () => !link.connected));
    }
  });
});

test('while she is hidden or the screen is locked she is not told where the pointer is', async () => {
  for (const away of ['hidden', 'locked']) {
    let x = 1150;
    await withLink({ cursor: () => ({ x: x += 1, y: 1200 }) }, async (link) => {
      const a = await attach(link, {});
      a.send(FRAME);
      assert.ok(await until(1, () => a.last('cursor') !== undefined));
      if (away === 'hidden') link.setVisible(false);
      else link.setSystemPaused(true);
      assert.ok(await until(1, () => a.last('fps_tier')!.tier === 'paused'));
      a.got.length = 0;
      await sleep(300);
      assert.equal(a.last('cursor'), undefined, away);
      a.close();
    });
  }
});

test('a button held since off her never hits her; one held since a hit goes past what lets it through, not a window above her', async () => {
  let down = false;
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }), buttonsDown: () => down }, async (link) => {
    const a = await attach(link, {});
    a.send(FRAME);
    a.send(CAPSULES);
    // A heartbeat, then the hit of a `cursor` three lines (CURSOR.keepalive apart) after the change.
    const hit = async () => {
      a.send({ type: 'heartbeat', frames: 1, render: 'idle' });
      const lines = () => a.got.filter((m) => m.type === 'cursor').length, n = lines();
      assert.ok(await until(1, () => lines() >= n + 3));
      return a.last('cursor')?.hit;
    };
    const rect = [{ x: 1140, y: 1190, w: 20, h: 20 }];
    link.setHitExclusions({ above: [], passThrough: rect });
    down = true;
    assert.equal(await hit(), false, 'held since a miss');
    link.setHitExclusions(NONE);
    assert.equal(await hit(), false, 'a press that began off her');
    down = false;
    assert.equal(await hit(), true);
    down = true;
    link.setHitExclusions({ above: [], passThrough: rect });
    assert.equal(await hit(), true, 'let through, held since a hit');
    link.setHitExclusions({ above: rect, passThrough: [] });
    assert.equal(await hit(), false, 'covered, held since a hit');
  });
});

test('a chain she answers busy, getting up from a sit, is asked again with its id until she starts it; a refused one is not', async () => {
  const userPlays: boolean[] = [];
  await withLink({ onUserPlay: (playing) => userPlays.push(playing) }, async (link) => {
    const a = await attach(link, { capabilities: ['actions', 'ack'] });
    const answers = [{ phase: 'rejected', reason: 'busy' }, { phase: 'started', reason: null }];
    a.onReceive = (m) => {
      if (m.type !== 'play_chain') return;
      if (m.start === 'gone') return a.send({ type: 'ack', req: m.req, ok: false, error: 'invalid' });
      a.send({ type: 'ack', req: m.req, ok: true });
      a.send({ type: 'action_played', play_id: m.play_id, id: m.start, chain: m.start, ...answers.shift() });
    };
    const end = await playChain(link, 'aster', 'wave', 1, () => true);
    assert.equal(end.kind === 'played' && end.played.phase, 'started');
    const asked = a.got.filter((m) => m.type === 'play_chain');
    assert.deepEqual([asked.length, new Set(asked.map((m) => m.play_id)).size], [2, 1]);
    assert.deepEqual([link.playingAction, userPlays], ['wave', [true]]);
    assert.deepEqual(await playChain(link, 'aster', 'gone', 1, () => true), { kind: 'refused', reason: 'invalid' });
    assert.deepEqual([a.got.filter((m) => m.type === 'play_chain').length, link.playingAction], [3, 'wave']);
    a.close();
  });
});
