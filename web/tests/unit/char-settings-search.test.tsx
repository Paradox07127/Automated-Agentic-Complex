// Settings search over the 行为 and 画面 rows: a result lands on its own group and row.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';

function mount() {
  mountPage(SettingsPage, '/?still=1&group=about');
}

async function search(q: string) {
  mount();
  fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: q } });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  localStorage.clear();
  window.location.hash = '';
});

it('a row of a plug-in\'s card opens 功能 at that row', async () => {
  await search('屏幕感知');
  fireEvent.click((await screen.findAllByRole('button', { name: /屏幕感知/ }))[0]!);
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.screen_awareness/));
});

it.each([
  ['full', '贴图分辨率', '贴图分辨率'],
  ['full', 'pitch', '镜头角度'],
  ['bust', 'pitch', '镜头角度'],
])('scrolls to the visible control in %s when searching for %s', async (framing, query, title) => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  await window.agenticComplex.settings.save({ 'beh.framing': framing });
  setDevMode(false);
  const landed = new Set<Element>();
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { landed.add(this); });
  await search(query);
  fireEvent.click(await screen.findByRole('button', { name: query === 'pitch' ? /俯仰角度/ : /贴图分辨率/ }));
  const row = await screen.findByRole('group', { name: title });
  expect(landed.has(row)).toBe(true);
  if (query === 'pitch') {
    fireEvent.keyDown(within(row).getByRole('slider'), { key: 'ArrowUp' });
    const key = framing === 'full' ? 'rnd.pitch' : 'rnd.bustPitch';
    await waitFor(async () => expect((await window.agenticComplex!.settings.read()).saved[key]).toBeGreaterThan(0));
  }
});
