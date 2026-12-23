import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAppearance, applyPage, type PageAppearance } from '../src/common/appearance.ts';

test('applying the theme already set sets nothing: a set fires nativeTheme updated, which applies again without end', () => {
  let sets = 0;
  const theme = { get themeSource() { return 'dark' as const; }, set themeSource(_v: 'system' | 'light' | 'dark') { sets += 1; } };
  const page = { glass: false, glassAlpha: 55, reduceMotion: false, zoom: 1 };
  applyAppearance({ theme: 'dark', ...page }, 'mac', { theme, window: null, panels: [] });
  assert.equal(sets, 0);
  applyAppearance({ theme: 'light', ...page }, 'mac', { theme, window: null, panels: [] });
  assert.equal(sets, 1);
});

test('减少动效 reaches the desktop panels as it does the main window; the glass stays on the main window', () => {
  const page = () => {
    const attributes = new Set<string>();
    const root = {
      toggleAttribute: (name: string, on: boolean) => (on ? attributes.add(name) : attributes.delete(name), on),
      style: { setProperty: () => {}, removeProperty: () => '' },
    };
    return { attributes, send: (_channel: string, p: PageAppearance) => applyPage(root, p) };
  };
  const main = page(), panels = [page(), page()];
  const window = { setVibrancy: () => {}, setBackgroundMaterial: () => {}, webContents: { setZoomMode: () => {}, setZoomFactor: () => {}, send: main.send } };
  for (const reduceMotion of [true, false]) {
    applyAppearance({ theme: 'dark', glass: true, glassAlpha: 55, reduceMotion, zoom: 1 }, 'mac', { theme: { themeSource: 'dark' }, window, panels });
    const calm = reduceMotion ? ['data-reduce-motion'] : [];
    assert.deepEqual([...main.attributes], ['data-window-glass', ...calm]);
    for (const p of panels) assert.deepEqual([...p.attributes], calm);
  }
});
