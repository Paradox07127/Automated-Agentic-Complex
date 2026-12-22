// What a settings save sends the running renderer (src/main/renderer/saved.ts): the live
// render settings, against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';

function setup(f: { sent?: boolean; link?: boolean } = {}, settings: Record<string, unknown> = {}) {
  const renders: Record<string, unknown>[] = [], results: ((r: CommandResult) => void)[] = [], log: string[] = [];
  let restarts = 0;
  const link = {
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

test('the walking sounds go as their volume and ground, and as gain 0 when off', () => {
  for (const [saved, steps] of [[{}, { gain: 1, ground: 'wood' }], [{ step_sounds_volume: 0.5, step_sounds_ground: 'concrete' }, { gain: 0.5, ground: 'concrete' }],
    [{ step_sounds: false, step_sounds_volume: 0.5 }, { gain: 0, ground: 'wood' }]] as const) {
    const s = setup({}, saved);
    s.saved.renderLive(['step_sounds']);
    assert.deepEqual(s.renders[0]!.steps, steps);
  }
});
