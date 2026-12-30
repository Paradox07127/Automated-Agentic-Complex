import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewLook } from '../src/common/camera-model.ts';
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

test('the picture effects and the quality tiers leave each other alone', () => {
  const style = { render_line: false, render_highlight: 0.3, render_extra_lights: false, render_self_shadow: false };
  const saved = { ...QUALITY_TIERS.medium, render_quality: 'medium' };
  assert.deepEqual(planSave(saved, null, style, 'mac').write, style);
  const picked = planSave({ ...saved, ...style }, null, { render_quality: 'low' }, 'mac').write;
  assert.deepEqual(Object.keys(style).filter((key) => key in picked), []);
});

test('the light tiers leave out the shadows in the rim light, and one saved before they came keeps its name', () => {
  for (const tier of ['ultra', 'high', 'medium', 'low', 'light'] as const) {
    const { render_rim_shadows: _, ...rows } = QUALITY_TIERS[tier];
    const read = current({ ...rows, render_quality: tier }, null, 'mac').values;
    assert.deepEqual([read.render_quality, read.render_rim_shadows], [tier, tier !== 'low' && tier !== 'light']);
  }
});

test('a tier saved with its former smoothing and sharpening has its rows of today, which stay when one of them changes', () => {
  for (const tier of ['medium', 'low', 'light'] as const) {
    const { render_sharpen: _, ...rows } = QUALITY_TIERS[tier];
    const saved = { ...rows, render_quality: tier, ...(tier === 'low' && { render_aa: 'smaa' }) };
    const read = current(saved, null, 'mac').values;
    assert.deepEqual({ ...read, ...QUALITY_TIERS[tier], render_quality: tier }, read);
    const later = current({ ...saved, ...planSave(saved, null, { render_shadow: '2048' }, 'mac').write }, null, 'mac').values;
    assert.deepEqual({ ...later, ...QUALITY_TIERS[tier], render_shadow: '2048', render_quality: 'custom' }, later);
  }
});

test('a tier saved while the original textures were every setting\'s default keeps its name and has its texture row of today', () => {
  for (const [tier, limit] of [['ultra', '0'], ['high', 'auto']] as const) {
    const { render_texture_limit: _, ...rows } = QUALITY_TIERS[tier];
    for (const saved of [rows, { ...rows, render_texture_limit: '0' }]) {
      const read = current({ ...saved, render_quality: tier }, null, 'mac').values;
      assert.deepEqual([read.render_quality, read.render_texture_limit], [tier, limit]);
    }
  }
  assert.equal(current({ render_quality: 'custom', render_texture_limit: '0' }, null, 'mac').values.render_texture_limit, '0');
});

test('the two lightest tiers draw the lower model, which a stored 75 or 50 percent of the triangles reads as', () => {
  for (const [tier, model] of [['ultra', '1'], ['high', '1'], ['medium', '1'], ['low', '2'], ['light', '2']] as const) {
    assert.equal(QUALITY_TIERS[tier].render_model_detail, model);
    for (const stored of model === '2' ? ['75', '50'] : ['100']) {
      const read = current({ ...QUALITY_TIERS[tier], render_model_detail: stored, render_quality: tier }, null, 'mac').values;
      assert.deepEqual([read.render_quality, read.render_model_detail], [tier, model]);
    }
  }
  assert.deepEqual(['100', '75', '50'].map((stored) => current({ render_quality: 'custom', render_model_detail: stored }, null, 'mac').values.render_model_detail), ['1', '2', '2']);
  for (const level of ['1', '2', '3', '4'])
    assert.equal((previewLook(current({ render_quality: 'custom', render_model_detail: level }, null, 'mac').values).build as { mesh_level: number }).mesh_level, Number(level));
});

test('a tier saved before 显卡忙时降低渲染比例 keeps its name and has its row of today', () => {
  for (const tier of ['light', 'low', 'medium', 'high', 'ultra'] as const) {
    const { render_auto_scale: _, ...rows } = QUALITY_TIERS[tier];
    const read = current({ ...rows, render_quality: tier }, null, 'mac').values;
    assert.deepEqual([read.render_quality, read.render_auto_scale], [tier, tier !== 'high' && tier !== 'ultra']);
  }
});

test('a tier saved without all its rows is 自定义 and keeps what the user chose', () => {
  const saved = { render_quality: 'medium', render_aa: 'taa', render_shadow: '512', render_sharpen: 0, render_texture_limit: '512' };
  const read = current(saved, null, 'mac').values;
  assert.deepEqual({ ...read, ...saved, render_quality: 'custom', render_scale: 1 }, read);
});

test('a tier sent back with one of its rows holds only while no other row of it changed since', () => {
  const low = { ...QUALITY_TIERS.low, render_quality: 'custom', render_bloom: true };
  const back = { render_quality: 'low', render_bloom: false };
  assert.deepEqual(planSave(low, null, back, 'windows').write, back);
  assert.deepEqual(planSave({ ...low, render_particles: true }, null, back, 'windows').write, { render_bloom: false });
});
