// Settings search over the 行为 and 画面 rows: a result lands on its own group and row.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  localStorage.clear();
  window.location.hash = '';
});

it('a row of a plug-in\'s card opens 功能 at that row', async () => {
  await search('屏幕感知');
  fireEvent.click((await screen.findAllByRole('button', { name: /屏幕感知/ }))[0]!);
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.screen_awareness/));
});

describe('settings search · 行为 and 画面 rows', () => {
  it('opens 自定义 at a row a search lands in it', async () => {
    setDevMode(false);
    await search('贴图分辨率');
    fireEvent.click(await screen.findByRole('button', { name: /贴图分辨率/ }));
    await waitFor(() => expect(document.querySelector('[data-row="rnd.texLimit"]')?.className).toMatch(/hl/));
  });
});
