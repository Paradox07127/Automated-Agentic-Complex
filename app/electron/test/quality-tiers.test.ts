import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, planSave } from '../src/common/settings.ts';
import { QUALITY_TIERS } from '../../../protocol/settings/quality.mts';

test('each preset round-trips on both hosts and restores earlier manual choices in one save', () => {
  const mine = { ...QUALITY_TIERS.high, render_quality: 'custom', render_scale: 0.77, render_sharpen: 0.35, render_particles: false };
  for (const platform of ['mac', 'windows'] as const) {
    for (const tier of ['light', 'low', 'medium', 'high', 'ultra'] as const) {
      const plan = planSave(mine, null, { render_quality: tier }, platform);
      assert.deepEqual(plan.effects, [{ kind: 'restartAvatar' }]);
      const picked = { ...mine, ...plan.write };
      assert.equal(current(picked, null, platform).values.render_quality, tier);
      assert.equal(picked.render_sharpen, QUALITY_TIERS[tier].render_sharpen);
      assert.deepEqual({ ...picked, ...planSave(picked, null, mine, platform).write }, mine);
    }
  }
});

test('a saved tier takes its rows of today, which stay when one of them changes', () => {
  const saved = { render_quality: 'low', render_aa: 'smaa', render_scale: 0.7 };
  assert.deepEqual({ ...current(saved, null, 'mac').values, ...QUALITY_TIERS.low }, current(saved, null, 'mac').values);
  const later = { ...saved, ...planSave(saved, null, { render_bloom: true }, 'mac').write };
  assert.deepEqual({ ...current(later, null, 'mac').values, ...QUALITY_TIERS.low, render_bloom: true, render_quality: 'custom' }, current(later, null, 'mac').values);
});

test('a tier sent back with one of its rows holds only while no other row of it changed since', () => {
  const low = { ...QUALITY_TIERS.low, render_quality: 'custom', render_bloom: true };
  const back = { render_quality: 'low', render_bloom: false };
  assert.deepEqual(planSave(low, null, back, 'windows').write, back);
  assert.deepEqual(planSave({ ...low, render_particles: true }, null, back, 'windows').write, { render_bloom: false });
});
