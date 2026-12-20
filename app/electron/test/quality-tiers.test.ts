import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, firstQuality, planSave } from '../src/common/settings.ts';

test('each preset round-trips on both hosts and restores earlier manual choices in one save', () => {
  const mine = { ...firstQuality({}, 'high'), render_quality: 'custom', render_scale: 0.77, render_sharpen: 0.35, render_particles: false };
  for (const platform of ['mac', 'windows'] as const) {
    for (const tier of ['light', 'low', 'medium', 'high', 'ultra'] as const) {
      const plan = planSave(mine, null, { render_quality: tier }, platform);
      assert.deepEqual(plan.effects, [{ kind: 'restartAvatar' }]);
      const picked = { ...mine, ...plan.write };
      assert.equal(current(picked, null, platform).values.render_quality, tier);
      assert.equal(picked.render_sharpen, 0);
      assert.deepEqual({ ...picked, ...planSave(picked, null, mine, platform).write }, mine);
    }
  }
});

test('the first launch writes the machine\'s tier and its rows only when none of them is stored', () => {
  assert.equal(firstQuality({}, 'medium').render_scale, 0.85);
  assert.deepEqual(firstQuality({ render_scale: 0.6 }, 'medium'), {});
  assert.deepEqual(firstQuality({ render_ground_shadow: 'off' }, 'high'), {});
  assert.deepEqual(firstQuality({ render_shadow: '2048' }, 'medium'), {});
  assert.deepEqual(firstQuality({ render_quality: 'custom' }, 'ultra'), {});
});
