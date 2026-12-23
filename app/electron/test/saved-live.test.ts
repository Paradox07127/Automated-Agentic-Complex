// What a settings save sends the running renderer (src/main/renderer/saved.ts): the live
// render settings, against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';

function setup(f: { sent?: boolean; link?: boolean; connected?: boolean } = {}, settings: Record<string, unknown> = {}) {
  const renders: Record<string, unknown>[] = [], results: ((r: CommandResult) => void)[] = [], log: string[] = [];
  let restarts = 0;
  const link = {
    connected: f.connected ?? false,
    sendSetRender: (payload: Record<string, unknown>, onResult?: (r: CommandResult) => void) => {
      renders.push(payload);
      results.push(onResult!);
      return f.sent ?? true;
    },
  };
  const saved = {
    renderLive: (keys: string[]) => sendLiveRender(f.link === false ? null : link, { render_outline: 'subtle', framing: 'bust', bust_camera_fov: 45, ...settings },
      keys, () => { restarts += 1; }, (line) => log.push(line)),
  };
  return { saved, link, renders, results, log, restarts: () => restarts };
}

test('a set_render whose ack is late while the renderer stays connected goes once more; a second late ack or a lost renderer restarts her', () => {
  const s = setup({ connected: true });
  s.saved.renderLive(['render_camera_yaw']);
  s.results[0]!({ ok: false, reason: 'timeout' });
  assert.equal(s.renders.length, 2, 'sent once more');
  assert.deepEqual(s.renders[1], s.renders[0]);
  s.results[1]!({ ok: true });
  assert.deepEqual([s.restarts(), s.log], [0, ['render live resend keys=render_camera_yaw why=timeout']]);
  const slow = setup({ connected: true });
  slow.saved.renderLive(['render_camera_yaw']);
  slow.results[0]!({ ok: false, reason: 'timeout' });
  slow.results[1]!({ ok: false, reason: 'timeout' });
  assert.deepEqual([slow.renders.length, slow.restarts(), slow.log.at(-1)], [2, 1, 'render live fallback keys=render_camera_yaw why=timeout'],
    'connected but the setting never took: restarted once, sent no third time');
  const lost = setup({ connected: true });
  lost.saved.renderLive(['render_camera_yaw']);
  lost.results[0]!({ ok: false, reason: 'timeout' });
  lost.results[1]!({ ok: false, reason: 'disconnected' });
  assert.deepEqual([lost.restarts(), lost.log.at(-1)], [1, 'render live fallback keys=render_camera_yaw why=disconnected']);
  const gone = setup({ connected: true });
  gone.saved.renderLive(['render_camera_yaw']);
  gone.link.connected = false;
  gone.results[0]!({ ok: false, reason: 'timeout' });
  assert.deepEqual([gone.renders.length, gone.restarts()], [1, 1], 'the link is down at the timeout');
});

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
  unsent.saved.renderLive(['render_outline']);
  assert.deepEqual([unsent.restarts(), unsent.log], [1, ['render live fallback keys=render_outline why=not_sent']]);
  const none = setup({ link: false });
  none.saved.renderLive(['render_facing_mode']);
  assert.deepEqual([none.restarts(), none.log], [1, ['render live fallback keys=render_facing_mode why=not_sent']]);
});

test('the walking sounds go as their volume and ground, and as gain 0 when off', () => {
  for (const [saved, steps] of [[{}, { gain: 1, ground: 'wood' }], [{ step_sounds_volume: 0.5, step_sounds_ground: 'concrete' }, { gain: 0.5, ground: 'concrete' }],
    [{ step_sounds: false, step_sounds_volume: 0.5 }, { gain: 0, ground: 'wood' }]] as const) {
    const s = setup({}, saved);
    s.saved.renderLive(['step_sounds']);
    assert.deepEqual(s.renders[0]!.steps, steps);
  }
});

test('a late ack of a set_render a newer save has followed sends nothing again, so the renderer ends on the newer one', () => {
  for (const newer of [true, false]) {
    const s = setup({ connected: true });
    const restart = () => { throw new Error('restarted'); };
    sendLiveRender(s.link, { framing: 'full' }, ['framing'], restart, (line) => s.log.push(line));
    if (newer) sendLiveRender(s.link, { framing: 'bust' }, ['framing'], restart, (line) => s.log.push(line));
    s.results[0]!({ ok: false, reason: 'timeout' });
    const framings = s.renders.map((r) => (r.camera as { framing: string }).framing);
    assert.deepEqual(framings, newer ? ['full', 'bust'] : ['full', 'full'], newer ? 'the newer save stands' : 'alone it goes once more');
    s.results.at(-1)!({ ok: true });
  }
});
