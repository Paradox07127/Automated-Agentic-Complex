import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAppearance } from '../src/common/appearance.ts';

test('applying the theme already set sets nothing: a set fires nativeTheme updated, which applies again without end', () => {
  let sets = 0;
  const theme = { get themeSource() { return 'dark' as const; }, set themeSource(_v: 'system' | 'light' | 'dark') { sets += 1; } };
  const page = { glass: false, glassAlpha: 55, reduceMotion: false, zoom: 1 };
  applyAppearance({ theme: 'dark', ...page }, 'mac', { theme, window: null });
  assert.equal(sets, 0);
  applyAppearance({ theme: 'light', ...page }, 'mac', { theme, window: null });
  assert.equal(sets, 1);
});
