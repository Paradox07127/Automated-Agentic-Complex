// What a settings save sends the running renderer (src/main/renderer/saved.ts): the live
// render settings, against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stationsPayload } from '../src/common/camera-model.ts';
import { planSave } from '../src/common/settings.ts';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { liveSaved } from '../src/main/renderer/saved.ts';

function setup(f: { sent?: boolean; link?: boolean } = {}) {
  const renders: Record<string, unknown>[] = [], results: ((r: CommandResult) => void)[] = [], log: string[] = [];
  let restarts = 0;
  const link = {
    sendSetRender: (payload: Record<string, unknown>, onResult?: (r: CommandResult) => void) => {
      renders.push(payload);
      results.push(onResult!);
      return f.sent ?? true;
    },
    touchSettingsChanged: () => true,
  };
  const saved = liveSaved({ link: f.link === false ? null : link, settings: () => ({ render_outline: 'subtle', framing: 'bust', bust_camera_fov: 45 }),
    restartAvatar: () => { restarts += 1; }, log: (line) => log.push(line) });
  return { saved, renders, results, log, restarts: () => restarts };
}

test('live render settings go as one set_render of the saved values; a failed or unsent one restarts her (renderLiveSaved)', () => {
  const s = setup();
  s.saved.renderLive(['render_outline', 'framing']);
  assert.equal(s.renders.length, 1);
  assert.equal(s.renders[0]!.outline, 'subtle');
  assert.deepEqual([(s.renders[0]!.camera as { framing: string }).framing, (s.renders[0]!.camera as { fov: number }).fov], ['bust', 45]);
  s.results[0]!({ ok: true });
  assert.deepEqual([s.restarts(), s.log], [0, []]);
  s.results[0]!({ ok: false, reason: 'timeout' });
  assert.deepEqual([s.restarts(), s.log], [1, ['render live fallback keys=render_outline,framing why=timeout']]);
  const unsent = setup({ sent: false });
  unsent.saved.renderLive(['render_dof']);
  assert.deepEqual([unsent.restarts(), unsent.log], [1, ['render live fallback keys=render_dof why=not_sent']]);
  const none = setup({ link: false });
  none.saved.renderLive(['render_facing_mode']);
  assert.deepEqual([none.restarts(), none.log], [1, ['render live fallback keys=render_facing_mode why=not_sent']]);
});

test('the room camera motion settings save without a restart and go out live as set_render.stations', () => {
  const changes = { scene_camera_motion: false, scene_camera_motion_amount: 0.5, scene_camera_motion_speed: 0.5, scene_camera_follow: 0.25 };
  assert.deepEqual(planSave({}, null, changes, 'mac'), { write: changes, restart: 'none', effects: [{ kind: 'renderLive', keys: Object.keys(changes) }] });
  const renders: Record<string, unknown>[] = [];
  const link = { sendSetRender: (payload: Record<string, unknown>) => { renders.push(payload); return true; }, touchSettingsChanged: () => true };
  liveSaved({ link, settings: () => changes, restartAvatar: () => assert.fail('restarted'), log: () => {} }).renderLive(Object.keys(changes));
  assert.deepEqual(renders[0]!.stations, { motion: false, amount: 0.5, speed: 0.5, follow: 0.25 });
  // Out of a slider's range reads as its default.
  assert.deepEqual(stationsPayload({ scene_camera_motion_amount: 3, scene_camera_follow: -1 }), { stations: { motion: true, amount: 1, speed: 1, follow: 0.5 } });
});
