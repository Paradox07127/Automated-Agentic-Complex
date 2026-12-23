// HostLink against a fake renderer on its socket or pipe.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CAPTURE_OFFERS, MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink, type LinkOptions } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { until } from './wait.ts';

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
    return { status: 200, body: Buffer.from('{}') };
  } }, agentdRunning: () => true, settings: () => ({ head_pat: false }), log: () => {}, companionLog: () => {}, stroke: () => {} });
  const remembered = { hiddenLayers: () => null, modSettings: () => ({ default: { tail: 1 } }), switches: () => ({ wave: false }) };
  await withLink({ ...reports.options, remembered }, async (link) => {
    link.on(reports.linkEvent);
    link.setVisible(false);
    for (const pid of [99, 100]) {
      const a = await attach(link, { pid, capabilities: ['touch', 'mod_settings', 'actions'] });
      a.send({ type: 'actions', character: 'aster', actions: [], switches: { wave: true }, behavior_capabilities: { short_walk: null } });
      assert.ok(await until(2, () => a.last('set_action_switches') !== undefined), `${a.types()}`);
      assert.equal(a.last('set_visible')!.visible, false);
      assert.equal(a.last('fps_tier')!.tier, 'paused');
      assert.equal(a.last('touch_settings')!.pat, false);
      assert.deepEqual(a.last('set_mod_settings')!.values, { tail: 1 });
      assert.deepEqual(a.last('set_action_switches')!.switches, { wave: false });
      a.close();
      assert.ok(await until(2, () => !link.connected));
    }
    assert.equal(puts.length, 2);
  });
});

test('the chosen sound output goes to each renderer that takes it, and again when it is changed', async () => {
  let device = 'usb';
  await withLink({ soundOutput: () => device }, async (link) => {
    for (const pid of [99, 100]) {
      const a = await attach(link, { pid, capabilities: ['audio_output'] });
      assert.ok(await until(1, () => a.last('set_audio_output')?.device === device));
      device = '';
      link.soundOutputChanged();
      assert.ok(await until(1, () => a.last('set_audio_output')?.device === ''));
      device = 'usb';
      a.close();
      assert.ok(await until(2, () => !link.connected));
    }
    const old = await attach(link, {});
    link.soundOutputChanged();
    assert.equal(old.last('set_audio_output'), undefined);
    old.close();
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

const REQUESTS = { offers: [...MOTION_OFFERS, ...CAPTURE_OFFERS] }, CAPABILITIES = ['ack', 'actions', 'capture', 'motion_overrides', 'render_live'];
const OVERRIDES = { chains: { a_start: false }, pools: {}, blend_in: { a_start: 0.2 } };

test('a capture and a motion save end with her reply, her refusal or the lost link', async () => {
  await withLink(REQUESTS, async (link) => {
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

    const saved = link.setMotionOverrides('aster', OVERRIDES), savedReq = await next('set_motion_overrides');
    const receipt = { req: savedReq, character: 'aster', applied: { chains: 1, pools: 0, blend_in: 0 }, adjusted: [] };
    a.send({ type: 'ack', req: savedReq, ok: true });
    a.send({ type: 'motion_overrides', ...receipt });
    assert.deepEqual((await saved).applied, receipt.applied);
    const refused = link.setMotionOverrides('aster', OVERRIDES);
    a.send({ type: 'ack', req: await next('set_motion_overrides'), ok: false, error: 'busy' });
    await assert.rejects(refused, { message: '正在切换角色或动作尚未加载完成，请稍后再试' });

    const lost: unknown[] = [];
    link.sendSetRender({ facing: 'front' }, (r) => lost.push(r));
    const shotLost = link.capture(), savedLost = link.setMotionOverrides('aster', OVERRIDES);
    a.close();
    await assert.rejects(shotLost, { code: 'failed' });
    await assert.rejects(savedLost, { message: '角色连接已断开' });
    assert.deepEqual(lost, [{ ok: false, reason: 'disconnected' }]);
  });
});

test('requests she never answers end as timeouts, a character switch too', async () => {
  await withLink({ ...REQUESTS, timeScale: WAIT_OUT_SCALE }, async (link) => {
    const a = await attach(link, { capabilities: CAPABILITIES }, 'ack, capture, motion_overrides and set_character');
    await assert.rejects(link.capture(), { code: 'timeout' });
    await assert.rejects(link.setMotionOverrides('aster', OVERRIDES), { message: '角色画面无响应' });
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

test('a button held since off her never hits her; one held since a hit goes past what lets it through, not a window above her', async () => {
  let down = false;
  await withLink({ cursor: () => ({ x: 1150, y: 1200 }), buttonsDown: () => down }, async (link) => {
    const a = await attach(link, {});
    a.send(FRAME);
    // Fresh capsules, then the hit of a `cursor` three lines (CURSOR.keepalive apart) after the change.
    const hit = async () => {
      a.send(CAPSULES);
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
