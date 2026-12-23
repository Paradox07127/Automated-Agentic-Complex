// What a settings save sends the running renderer, against a fake link.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandResult } from '../src/main/renderer/link.ts';
import { sendLiveRender } from '../src/main/renderer/saved.ts';

function setup() {
  const renders: Record<string, unknown>[] = [], results: ((r: CommandResult) => void)[] = [];
  const state = { sent: true, restarts: 0 };
  const link = { connected: true, sendSetRender: (payload: Record<string, unknown>, onResult?: (r: CommandResult) => void) => {
    renders.push(payload);
    results.push(onResult!);
    return state.sent;
  } };
  return { renders, results, state, link, save: (settings: Record<string, unknown>) => sendLiveRender(link, settings, ['key'], () => { state.restarts += 1; }, () => {}) };
}
const late = { ok: false, reason: 'timeout' } as const;

test('a live value she did not take goes once more after a late answer, then she restarts with it; one she cannot be sent restarts her at once', () => {
  const s = setup();
  s.save({ render_outline: 'subtle' });
  assert.equal(s.renders[0]!.outline, 'subtle');
  s.results[0]!(late);
  assert.deepEqual([s.renders.length, s.state.restarts], [2, 0]);
  s.results[1]!(late);
  assert.deepEqual([s.renders.length, s.state.restarts], [2, 1]);
  s.state.sent = false;
  s.save({});
  assert.equal(s.state.restarts, 2);
});

test('a late answer to an older save does not put its values back over the newer one', () => {
  const s = setup();
  s.save({ render_outline: 'subtle' });
  s.save({ render_outline: 'original' });
  s.results[0]!(late);
  assert.equal(s.renders.length, 2);
});

test('the walking sounds go as their volume and ground, and as gain 0 when off', () => {
  const s = setup();
  s.save({ step_sounds_volume: 0.5, step_sounds_ground: 'concrete' });
  s.save({ step_sounds: false, step_sounds_volume: 0.5 });
  assert.deepEqual(s.renders.map((r) => r.steps), [{ gain: 0.5, ground: 'concrete' }, { gain: 0, ground: 'wood' }]);
});
