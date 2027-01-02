// HostLink against a fake renderer on its socket or pipe.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BodyState } from '../src/common/c3.ts';
import { HostLink, LINK_TIMING, type LinkOptions } from '../src/main/renderer/link.ts';
import { playChain } from '../src/main/renderer/play-chain.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { currentCharacterOf } from '../src/main/wiring.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { settle, sleep, until } from './wait.ts';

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
  a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: [], ...hello });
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
    peer.send({ type: 'hello', role: 'avatar', pid: 100, protocol: 3, character: 'aster', capabilities: [] });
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
  } }, agentdRunning: () => true, withBodyState: (put) => put(null), weaponHidden: () => false, settings: () => ({ touch_regions: false, plugins: { garment_pull: false } }), log: () => {}, dressed: (c) => c, motionEdits: () => {} });
  reports.agentdCharacter('aster');
  const remembered = { hiddenLayers: () => null, modSettings: () => ({ default: { tail: 1 } }), switches: () => ({ wave: false }) };
  await withLink({ ...reports.options, remembered }, async (link) => {
    link.on(reports.linkEvent);
    const hides: string[] = [];
    link.on((e) => { if (e.kind === 'hidden') hides.push(e.kind); });
    link.setVisible(false);
    assert.deepEqual(hides, ['hidden'], 'told while no renderer runs');
    for (const pid of [99, 100]) {
      // The second was launched with the arguments of a character it could not load.
      const a = await attach(link, { pid, capabilities: ['actions'],
        ...(pid === 100 && { fallback: { requested: 'birch', code: 'load_failed' } }) });
      a.send({ type: 'actions', character: 'aster', actions: [], switches: { wave: true }, behavior_capabilities: { short_walk: true } });
      assert.ok(await until(2, () => a.last('set_action_switches') !== undefined), `${a.types()}`);
      assert.equal(a.last('set_visible')!.visible, false);
      assert.equal(a.last('fps_tier')!.tier, 'paused');
      assert.equal(a.last('touch_settings')!.pat, false);
      assert.equal(a.last('touch_settings')!.garment_pull, false);
      assert.deepEqual(a.last('set_mod_settings')?.values, pid === 100 ? { tail: 1 } : undefined);
      assert.deepEqual(a.last('set_action_switches')!.switches, { wave: false });
      a.close();
      assert.ok(await until(2, () => !link.connected));
    }
    assert.equal(puts.length, 2);
  });
});

test('one who leaves with her effect is not paused before it is over; a hide at once pauses her', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { pid: 99 });
    assert.ok(await until(2, () => a.last('fps_tier') !== undefined));
    const sent = async (hide: () => void) => {
      const from = a.got.length;
      hide();
      link.sendQuit('halt');
      assert.ok(await until(2, () => a.types().slice(from).includes('quit')), `${a.types()}`);
      return a.got.slice(from).filter((m) => ['set_visible', 'fps_tier'].includes(m.type)).map((m) => m.type === 'fps_tier' ? m.tier : [m.visible, m.leave]);
    };
    assert.deepEqual(await sent(() => link.setVisible(false, true, true)), [[false, true]]);
    assert.deepEqual(await sent(() => { link.setVisible(true); link.setVisible(false); }), [[true, undefined], 'interactive', [false, undefined], 'paused']);
    a.close();
  });
});

test('a preview opened before the new renderer connects never asks for the uninstalled character or her outfit', async () => {
  await withLink({}, async (link) => {
    const avatar = await attach(link, { appearance: 'coat', hidden_layers: ['hat'] });
    const preview = (launch: string) => [currentCharacterOf({ current: null }, link, launch), link.currentAppearance, link.hiddenLayers];
    link.rosterChanged([{ id: 'aster' }]);
    assert.deepEqual(preview('aster'), ['aster', 'coat', ['hat']]);
    avatar.close();
    assert.ok(await until(2, () => !link.connected));
    assert.deepEqual(preview('aster'), ['aster', 'coat', []]);
    link.rosterChanged([]);
    assert.deepEqual(preview(''), [null, null, []]);
    link.rosterChanged([{ id: 'birch' }]);
    assert.deepEqual(preview('birch'), ['birch', null, []]);
  });
});

test('a renderer that could not load the model she wears is not taken, and she is to have her own look', async () => {
  const lost: unknown[] = [];
  await withLink({ worn: { by: (id) => (id === 'robe' ? 'aster' : null), lost: (...a) => lost.push(a) } }, async (link) => {
    const failed: unknown[] = [];
    link.on((e) => { if (e.kind === 'character' && e.event.kind === 'failed') failed.push(e.event.id); });
    const a = new FakeAvatar(link);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'cedar', capabilities: [], fallback: { requested: 'robe', code: 'load_failed' } });
    assert.ok(await until(2, () => lost.length === 1));
    link.rendererFailed('robe', { code: 'load_failed' });
    link.rendererFailed('robe', { code: 'host_exit' });
    assert.deepEqual([link.connected, link.currentCharacter, lost, failed],
      [false, null, [['aster', 'robe', { code: 'load_failed' }, true], ['aster', 'robe', { code: 'load_failed' }, true]], ['aster']]);
    a.close();
  });
});

test('the switches of a look whose package she does not show now are kept, not drawn on the look she has', async () => {
  const lost = () => {}, by = (id: string) => (id === 'robe' ? 'aster' : null);
  const remembered = { hiddenLayers: () => null, modSettings: () => ({ robe: { hat: 1 }, summer: { hat: 2 } }), switches: () => ({}) };
  await withLink({ worn: { by, lost }, remembered }, async (link) => {
    const drawn = (a: FakeAvatar) => a.got.filter((m) => m.type === 'set_mod_settings').map((m) => [m.appearance, m.values]);
    // Launched as someone it could not load, with her sets left out.
    const a = await attach(link, { fallback: { requested: 'birch', code: 'load_failed' } });
    a.onReceive = (m) => { if (m.type === 'set_mod_settings') a.send({ type: 'mod_settings', req: m.req, character: m.character, appearance: m.appearance, values: m.values, adjusted: [] }); };
    assert.deepEqual(await link.setModSettings('aster', 'robe', { hat: 3 }), { req: null, character: 'aster', appearance: 'robe', values: { hat: 3 }, adjusted: [] });
    link.sendSetRender({ facing: 'front' });
    assert.ok(await until(1, () => a.last('set_render') !== undefined));
    assert.deepEqual(drawn(a), [['summer', { hat: 2 }]]);
    a.close();
    assert.ok(await until(2, () => !link.connected));
    const worn = await attach(link, { character: 'robe' });
    assert.deepEqual((await link.setModSettings('aster', 'default', { hat: 4 })).values, { hat: 4 });
    void link.setModSettings('aster', 'robe', { hat: 5 }).catch(() => {});
    assert.ok(await until(1, () => drawn(worn).length > 0));
    assert.deepEqual(drawn(worn), [['default', { hat: 5 }]]);
    worn.close();
  });
});

test('a rate and a music shift set while she is paused are told at once', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] });
    a.onReceive = (m) => { if (m.type === 'control_action') a.send({ type: 'ack', req: m.req, ok: true }); };
    const play_id = link.playListed('aster', 'wave', 1, false)!;
    a.send({ type: 'action_played', play_id, id: 'wave', phase: 'started', reason: null });
    a.send({ type: 'action_progress', play_id, id: 'wave', t_s: 3, duration_s: 9, paused: true });
    assert.ok(await until(1, () => link.actionProgress?.paused === true));
    const told: unknown[] = [];
    link.on((e) => { if (e.kind === 'actionProgress') told.push([e.progress?.t, e.progress?.rate, e.progress?.shift]); });
    await link.controlAction({ op: 'rate', rate: 0.5 });
    await link.controlAction({ op: 'shift', by: 0.25 });
    assert.deepEqual(told, [[3, 0.5, 0], [3, 0.5, 0.25]]);
    a.close();
  });
});

test('a rate she takes while a newer play waits for its answer is of the play it was for', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] });
    const first = link.playListed('aster', 'wave', 1, false)!;
    a.send({ type: 'action_played', play_id: first, id: 'wave', phase: 'started', reason: null });
    assert.ok(await until(1, () => link.livePlays.length === 1));
    const changed = link.controlAction({ op: 'rate', rate: 0.5 });
    const second = link.playListed('aster', 'nod', 1, false)!;
    assert.ok(await until(1, () => a.last('control_action') !== undefined));
    a.send({ type: 'ack', req: a.last('control_action')!.req, ok: true });
    await changed;
    assert.equal(link.playWaits(first), true);
    a.send({ type: 'action_played', play_id: second, id: 'nod', phase: 'rejected', reason: 'unknown_action' });
    a.send({ type: 'action_progress', play_id: first, id: 'wave', t_s: 3, duration_s: 9, paused: false });
    assert.ok(await until(1, () => link.actionProgress !== null));
    assert.equal(link.actionProgress!.rate, 0.5);
    assert.equal(link.playWaits(second), false, 'the older one on stage waits for nothing');
    a.close();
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
    const a = await attach(link, { capabilities: [] });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0 });
    a.send({ type: 'playback', speech_id: 'bad', clause_id: 'c0', state: 'ended', sample: 0, rate: 48000 });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => link.speaking));
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'ended', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => !link.speaking));
    a.close();
  });
});

const CAPABILITIES = ['actions', 'capture'];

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
    const shot = link.capture(100), shotReq = await next('capture');
    a.send({ type: 'ack', req: shotReq, ok: true });
    a.send({ type: 'captured', req: shotReq, file: 'a.png', width: 1080, height: 1920 });
    assert.deepEqual(await shot, { file: 'a.png', width: 1080, height: 1920 });
    const busy = link.capture(100);
    a.send({ type: 'ack', req: await next('capture'), ok: false, error: 'busy' });
    await assert.rejects(busy, { code: 'busy' });

    const lost: unknown[] = [];
    link.sendSetRender({ facing: 'front' }, (r) => lost.push(r));
    const shotLost = link.capture(100);
    a.close();
    await assert.rejects(shotLost, { code: 'failed' });
    assert.deepEqual(lost, [{ ok: false, reason: 'disconnected' }]);
  });
});

test('all the page waits for ends at once when the link is lost: a play, her list, a save, a switch of character, look and layers', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] }), failed: string[] = [];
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
    a.send({ ...hello, pid: 98, protocol: 1 });
    a.send({ ...hello, protocol: 3 });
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
    const a = await attach(link, { capabilities: [] });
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

test('a list she sent before her package loaded again neither answers a question nor is kept', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] }), asked = () => a.got.filter((m) => m.type === 'get_actions').length;
    const list = (id: string) => a.send({ type: 'actions', character: 'aster', switches: { [id]: true }, actions: [] });
    const lists = [link.actions('aster')];
    assert.ok(await until(1, () => asked() === 1));
    link.sendSetCharacter('aster', null, true);
    lists.push(link.actions('aster'));
    assert.ok(await until(1, () => asked() === 2));
    list('old');
    a.send({ type: 'character_changed', req: a.last('set_character')!.req, id: 'aster', ms: 1 });
    await until(1, () => asked() === 3);
    list('new');
    assert.deepEqual((await Promise.all([...lists, link.actions('aster')])).map((m) => m.switches), Array(3).fill({ new: true }));
    a.close();
  });
});

test('requests she never answers end as timeouts, a character switch too', async () => {
  await withLink({ timeScale: WAIT_OUT_SCALE }, async (link) => {
    const a = await attach(link, { capabilities: CAPABILITIES }, 'ack, capture, motion_overrides and set_character');
    await assert.rejects(link.capture(100), { code: 'timeout' });
    assert.deepEqual(await new Promise((r) => link.sendSetRender({ outline: 'subtle' }, r)), { ok: false, reason: 'timeout' });
    const failed = new Promise((resolve) => link.on((e) => { if (e.kind === 'character') resolve(e.event); }));
    link.sendSetCharacter('birch', null);
    assert.deepEqual(await failed, { kind: 'failed', id: 'birch', reason: 'switch_timeout' });
    a.close();
  });
});

test('while a placement waits for her answer, what is asked meanwhile goes out as one after it, with the newest of each value', async () => {
  const heard: string[] = [];
  await withLink({}, async (link) => {
    const a = await attach(link, {});
    const ask = (name: string, p: Parameters<HostLink['sendSetPlacement']>[0]) =>
      assert.ok(link.sendSetPlacement(p, (r) => heard.push(`${name} ${r.ok ? 'ok' : r.reason}`)));
    const placed = () => a.got.filter((m) => m.type === 'set_placement').map(({ v: _v, type: _type, req: _req, ...p }) => p);
    const answer = (ok: boolean) => a.send({ type: 'ack', req: a.last('set_placement')!.req, ok, ...(!ok && { error: 'busy' }) });
    ask('first', { scale: 1.1, ground: 10 });
    ask('place', { x: 400, y: 100 });
    for (const n of [2, 3, 4]) ask(`size ${n}`, { scale: 1 + n / 10, ground: 10 * n });
    // A message she got after them: whatever was sent before it is there too.
    link.sendQuit('mark');
    assert.ok(await until(2, () => a.last('quit') !== undefined));
    assert.deepEqual(placed(), [{ scale: 1.1, ground: 10 }]);
    answer(false);
    assert.ok(await until(2, () => placed().length > 1));
    assert.deepEqual(placed().slice(1), [{ x: 400, y: 100, scale: 1.4, ground: 40 }]);
    answer(true);
    assert.ok(await until(2, () => heard.length === 5));
    assert.deepEqual(heard.splice(0).sort(), ['first busy', 'place ok', 'size 2 ok', 'size 3 ok', 'size 4 ok']);
    ask('last', { scale: 1 });
    ask('after it', { scale: 1.2 });
    a.close();
    assert.ok(await until(2, () => heard.length === 2));
    assert.deepEqual(heard.sort(), ['after it disconnected', 'last disconnected']);
  });
});

test('while she takes no clicks her renderer, which tests the pointer too, lets it through everywhere, one that connects then as well', async () => {
  await withLink({}, async (link) => {
    const near = [{ x: 1140, y: 1190, w: 20, h: 20 }];
    const passes = (a: FakeAvatar, x: number, y: number) => ((a.last('pass_through')?.rects ?? []) as typeof near)
      .some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
    for (const key of ['clickThroughAll', 'actingThrough', 'gameDriven'] as const) {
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

test('the click-through key turns the user\'s own choice while a program\'s game already holds it on', async () => {
  await withLink({}, async (link) => {
    link.gameDriven = true;
    assert.deepEqual([link.toggleClickThrough(), link.clickThroughAll], [true, true]);
    link.gameDriven = false;
    assert.deepEqual([link.clickThroughAll, link.toggleClickThrough(), link.clickThroughAll], [true, false, false]);
  });
});

test('the shell takes the pointer for hers only while her renderer says so, and not from one that is gone', async () => {
  await withLink({}, async (link) => {
    const a = await attach(link, {});
    assert.equal(link.pointerOnHer, false);
    a.send({ type: 'pointer', on_her: true });
    assert.ok(await until(1, () => link.pointerOnHer));
    a.send({ type: 'pointer', on_her: false });
    assert.ok(await until(1, () => !link.pointerOnHer));
    a.send({ type: 'pointer', on_her: true });
    assert.ok(await until(1, () => link.pointerOnHer));
    a.close();
    assert.ok(await until(2, () => !link.connected));
    assert.equal(link.pointerOnHer, false, 'gone');
    const next = await attach(link, {});
    assert.equal(link.pointerOnHer, false, 'restarted');
    next.close();
  });
});

test('a chain she answers busy, getting up from a sit, is asked again with its id until she starts it; a refused one is not, and one without an answer is given up', async (t) => {
  const userPlays: boolean[] = [];
  await withLink({ onUserPlay: (playing) => userPlays.push(playing) }, async (link) => {
    const a = await attach(link, { capabilities: ['actions'] });
    const answers = [{ phase: 'rejected', reason: 'busy' }, { phase: 'started', reason: null }];
    a.onReceive = (m) => {
      if (m.type !== 'play_chain') return;
      if (m.start === 'gone') return a.send({ type: 'ack', req: m.req, ok: false, error: 'invalid' });
      a.send({ type: 'ack', req: m.req, ok: true });
      a.send({ type: 'action_played', play_id: m.play_id, id: m.start, chain: m.start, ...answers.shift() });
    };
    const state = (rev: number, holder: string | null) => a.send({ type: 'body_state', rev, at_ms: rev, holder, user_dances: false, blocks: [],
      places: { floor_seat: true, window_tops: [], walk: { left_pt: 0, right_pt: 800, free_left: 200, free_right: 200 } } });
    state(1, 'seat');
    const playing = playChain(link, 'aster', 'wave');
    assert.ok(await until(2, () => answers.length === 1));
    state(2, 'seat');
    await sleep(400);
    assert.equal(a.got.filter((m) => m.type === 'play_chain').length, 1, 'no repeats while she gets up');
    state(3, null);
    assert.ok(await until(2, () => answers.length === 0), 'her body is free');
    const end = await playing;
    assert.equal(end.kind === 'played' && end.played.phase, 'started');
    const asked = a.got.filter((m) => m.type === 'play_chain');
    assert.deepEqual([asked.length, new Set(asked.map((m) => m.play_id)).size], [2, 1]);
    assert.deepEqual([link.playingAction, userPlays], ['wave', [true]]);
    assert.deepEqual(await playChain(link, 'aster', 'gone'), { kind: 'refused', reason: 'invalid' });
    assert.deepEqual([a.got.filter((m) => m.type === 'play_chain').length, link.playingAction], [3, 'wave']);
    let taken = false;
    link.on((e) => { if (e.kind === 'message' && e.message.type === 'body_state') taken = true; });
    a.onReceive = (m) => {
      if (m.type !== 'play_chain') return;
      a.send({ type: 'ack', req: m.req, ok: true });
      state(4, null);
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const silent = playChain(link, 'aster', 'sit');
    for (let n = 0; n < 1000 && !taken; n += 1) await settle();
    t.mock.timers.tick(LINK_TIMING.playStart * 1000);
    t.mock.timers.reset();
    assert.deepEqual([await silent, link.livePlays.map((p) => p.id)], [{ kind: 'timeout' }, ['wave']]);
    a.close();
  });
});

test('she performs from a dance or a live follow until its end, through the gap between two dances of a list', async () => {
  const told: BodyState[] = [], performing: boolean[] = [];
  await withLink({ onBodyState: (s) => told.push(s), dance: () => '/baked' }, async (link) => {
    link.on((e) => { if (e.kind === 'performing') performing.push(link.performing); });
    const a = await attach(link, { capabilities: ['actions'] });
    const state = (rev: number, dances: boolean, holder: string | null = null) => a.send({ type: 'body_state', rev, at_ms: rev, holder, user_dances: dances, blocks: [],
      places: { floor_seat: true, window_tops: [], walk: { left_pt: 0, right_pt: 800, free_left: 200, free_right: 200 } } });
    const last = () => { const s = told.at(-1); return s && [s.rev, s.holder, s.user_dances]; };
    const reads = async (...want: unknown[]) => assert.ok(await until(2, () => JSON.stringify(last()) === JSON.stringify(want)), JSON.stringify(last()));
    const play = (id: string) => {
      const played = link.playListed('aster', id, 1, false)!;
      return (phase: string) => a.send({ type: 'action_played', play_id: played, id, phase, reason: null });
    };
    state(1, false);
    await reads(1, null, false);
    const wave = play('wave');
    wave('started');
    state(2, false, 'user');
    await reads(2, 'user', false);
    wave('completed');
    assert.ok(await until(2, () => link.livePlays.length === 0));
    await sleep(0);
    const first = play('mmd_a');
    await sleep(0);
    assert.ok(link.performing, 'from the ask on, before her answer');
    first('started');
    state(3, true, 'user');
    await reads(3, 'user', true);
    // As the setlist: the next one goes out on the answer that ends the one before.
    let second: ReturnType<typeof play> | null = null;
    const off = link.on((e) => { if (e.kind === 'message' && e.message.type === 'action_played' && e.message.phase === 'completed' && second === null) second = play('mmd_b'); });
    first('completed');
    state(4, false);
    await reads(4, 'user', true);
    off();
    second!('started');
    second!('completed');
    await reads(4, null, false);
    link.following = true;
    assert.ok(await until(2, () => (a.last('pass_through')?.rects as unknown[] | undefined)?.length === 1), 'a click goes through her');
    state(5, false, 'walk');
    await reads(5, 'walk', false);  // agentd, which gave her to the video, is told only what the renderer says
    link.following = false;
    assert.ok(await until(2, () => (a.last('pass_through')?.rects as unknown[]).length === 0));
    assert.deepEqual(performing, [true, false, true, false]);
    link.following = true;
    a.close();
    assert.ok(await until(2, () => !link.performing), 'no renderer');
    const next = await attach(link, {});
    assert.ok(link.performing);
    assert.ok(await until(2, () => next.last('pass_through') !== undefined));
    next.close();
  });
});
