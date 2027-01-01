// A dance with a look and a first view of its own: on the desktop, and on the dance page's stage.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DanceLook, DanceView } from '../../../protocol/ui-bridge/dances.mts';
import { PushSource } from '../src/common/push.ts';
import { lookConfig } from '../src/common/dances.ts';
import { PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import { type PreviewSelection, PreviewSession } from '../src/main/preview/session.ts';
import { followDanceLook } from '../src/main/renderer/dance-look.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { settle, until } from './wait.ts';

const NEAR: DanceView = { shot: 'close', fov: 40, turn: -30, tilt: 5, zoom: 0.9, pan: [0.1, -0.2], aspect: 1.5 };

test('a dance comes on in its own look from its own place, a save meanwhile keeps that look, and the user\'s own comes back after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c3-look-'));
  const looks: Record<string, DanceLook> = { mmd_a: { 'rnd.lightStrength': 2, 'rnd.outline': 'contrast' } };
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {},
    danceView: (id) => (id === 'mmd_a' ? NEAR : null), danceLook: (id) => lookConfig(looks[id]) });
  const config: Record<string, unknown> = { render_light_strength: 0.5, render_grading: 1.5 };
  const save = () => sendLiveRender(link, config, [], assert.fail, () => {});
  const desktop = followDanceLook(link, save);
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link);
  const worn = () => a.got.filter((m) => m.type === 'set_render').map((m) => {
    const { light, outline, effects } = m as unknown as { light: { strength: number }; outline: string; effects: { grading: number } };
    return [light.strength, outline, effects.grading];
  });
  const plays = async (id: string) => {
    const n = a.got.length, done = link.playAction('aster', id, 1, false);
    assert.ok(await until(2, () => a.got.slice(n).some((m) => m.type === 'play_action')));
    const ask = a.last('play_action')!;
    a.send({ type: 'action_played', play_id: ask.play_id, id, phase: 'started', reason: null });
    await done;
    return ask;
  };
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.connected));
    const ask = await plays('mmd_a');
    assert.deepEqual(ask.view, { shot: 'close', fov: 40, turn: -30, tilt: 5, zoom: 0.9, pan_x: 0.1, pan_y: -0.2, aspect: 1.5 });
    assert.ok(await until(2, () => worn().length === 1));
    assert.deepEqual(worn()[0], [2, 'contrast', 1.5]);
    config.render_light_strength = 0.75;
    save();
    assert.ok(await until(2, () => worn().length === 2));
    assert.deepEqual(worn()[1], [2, 'contrast', 1.5]);
    looks.mmd_a = { 'rnd.lightStrength': 1.5 };
    desktop.changed();
    desktop.changed();
    a.send({ type: 'action_played', play_id: ask.play_id, id: 'mmd_a', phase: 'completed', reason: null });
    assert.ok(await until(2, () => worn().length === 4));
    assert.deepEqual(worn().slice(2), [[1.5, 'original', 1.5], [0.75, 'original', 1.5]]);
    const plain = await plays('mmd_b');
    assert.equal(plain.view, undefined);
    for (const [control, line] of [[{ op: 'view', view: NEAR }, { op: 'view', view: ask.view }],
      [{ op: 'view', view: null }, { op: 'view', view: { shot: 'full', fov: 30, turn: 0, tilt: 0, zoom: 1, pan_x: 0, pan_y: 0, aspect: 1 } }]] as const) {
      const n = a.got.length, done = link.controlAction(control);
      assert.ok(await until(2, () => a.got.length > n));
      const { v: _v, type: _type, req, play_id: _play, ...rest } = a.last('control_action')!;
      assert.deepEqual(rest, line);
      a.send({ type: 'ack', req, ok: true });
      await done;
    }
    assert.equal(worn().length, 4, 'one without a look of its own changes nothing');
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('what the page drags shows at once over the look of the dance on its stage, without another load', async () => {
  const sent: Record<string, unknown>[] = [];
  const session = new PreviewSession<string>({ transport: { start() {}, stop() {}, send: (m) => sent.push(m) > 0 }, presenter: { active: true, clear() {}, present() {} }, log() {} });
  const view: PreviewView = { progress: new PushSource('progress'), position: new PushSource('position'), place() {}, hide() {}, view() {}, control() {}, camera() {}, setVolume() {}, onReload() {},
    packagesChanged() {}, sequence: async () => {}, look: (look) => session.look(look), load: async (s: PreviewSelection) => { await session.load(s); return true; } };
  const own: Record<string, number> = { mmd_a: 1 };
  const c = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), library: async () => ({ package: '/b.acchar', overlay: null, character: 'si', clips: [] }),
    dance: () => '/cache', look: (dance, tried) => ({ build: {}, strength: tried?.['rnd.lightStrength'] ?? own[dance ?? ''] ?? 0 }) });
  c.tryLook({ 'rnd.lightStrength': 9 });
  assert.equal(sent.length, 0);
  c.tryLook(null);
  void c.show({ x: 0, y: 0, w: 300, h: 400 }, 'mmd_a', false, 0, true).catch(() => {});
  await settle();
  const strengths = () => sent.filter((m) => m.op === 'load' || m.op === 'look').map((m) => [m.op, (m.look as { strength: number }).strength]);
  assert.deepEqual(strengths(), [['load', 1]]);
  c.tryLook({ 'rnd.lightStrength': 1.5 });
  c.tryLook({ 'rnd.lightStrength': 1.5 });
  own.mmd_a = 1.75;
  c.lookChanged();
  c.tryLook(null);
  assert.deepEqual(strengths().slice(1), [['look', 1.5], ['look', 1.75]]);
  c.tryLook({ 'rnd.lightStrength': 9 });
  void c.show({ x: 0, y: 0, w: 300, h: 400 }, 'mmd_b', false, 0, true).catch(() => {});
  await settle();
  assert.deepEqual(strengths().at(-1), ['load', 0], 'another dance does not take it over');
  c.hide();
  c.tryLook({ 'rnd.lightStrength': 0.5 });
  assert.equal(strengths().length, 5);
  session.disconnect();
});
