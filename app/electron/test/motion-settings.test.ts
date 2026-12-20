import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadOverrides, overridesEmpty, parseOverrides, storeOverrides } from '../src/common/motion-overrides.ts';

const SET = { chains: { c: true }, pools: { p: [{ clip: 'a', weight: 1 }, { clip: 'b', weight: 100000 }] }, blend_in: { a: 0, b: 2 } };

test('overrides: config.json motion_overrides keeps one set per character; other characters and keys stay', () => {
  const config = { mute: true, motion_overrides: { cedar: { chains: {}, pools: {}, blend_in: {} }, bad: { chains: 1 } } };
  const stored = storeOverrides(config, 'si', parseOverrides({ ...SET, notes: { c: 'n' } })!);
  assert.deepEqual(stored, { mute: true, motion_overrides: { ...config.motion_overrides, si: { ...SET, notes: { c: 'n' } } } });
  assert.deepEqual(loadOverrides(stored, 'si'), { ...SET, notes: { c: 'n' } });
  assert.equal(loadOverrides(stored, 'bad'), null);
  assert.equal(loadOverrides({}, 'si'), null);
  assert.equal(overridesEmpty(loadOverrides(stored, 'cedar')!), true);
  assert.equal(overridesEmpty(parseOverrides({ chains: {}, pools: {}, blend_in: {}, notes: { c: 'n' } })!), true);
  assert.equal(overridesEmpty(loadOverrides(stored, 'si')!), false);
});
