// What a settings save sends the running renderer, against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';

function setup() {
  const renders: Record<string, unknown>[] = [], results: ((r: CommandResult) => void)[] = [];
  const state = { sent: true, restarts: 0 };
  const link = { danceLook: {} as Record<string, unknown>, sendSetRender: (payload: Record<string, unknown>, onResult?: (r: CommandResult) => void) => {
    renders.push(payload);
    results.push(onResult!);
    return state.sent;
  } };
  return { renders, results, state, link, save: (settings: Record<string, unknown>) => sendLiveRender(link, settings, ['key'], () => { state.restarts += 1; }, () => {}) };
}

test('a live value she refuses or cannot be sent restarts her with it; a late answer does not', () => {
  const s = setup();
  s.save({ render_outline: 'subtle' });
  assert.equal(s.renders[0]!.outline, 'subtle');
  s.results[0]!({ ok: false, reason: 'timeout' });
  assert.deepEqual([s.renders.length, s.state.restarts], [1, 0]);
  s.results[0]!({ ok: false, reason: 'invalid' });
  assert.equal(s.state.restarts, 1);
  s.state.sent = false;
  s.save({});
  assert.equal(s.state.restarts, 2);
});

test('the cloth settings go to her as she runs', () => {
  const s = setup();
  s.save({ render_imported_physics: false, render_cloth_lightness: 0.4, render_mmd_swing: 0.5, render_cloth_wind: false });
  assert.deepEqual(s.renders[0]!.cloth, { enhanced: false, lightness: 0.4, swing: 0.5, wind: false });
});

test('the motion sounds go as their volume and ground, and as gain 0 when off', () => {
  const s = setup();
  s.save({ step_sounds_volume: 0.5, step_sounds_ground: 'concrete' });
  s.save({ step_sounds: false, step_sounds_volume: 0.5 });
  assert.deepEqual(s.renders.map((r) => r.steps), [{ gain: 0.5, ground: 'concrete' }, { gain: 0, ground: 'wood' }]);
});
