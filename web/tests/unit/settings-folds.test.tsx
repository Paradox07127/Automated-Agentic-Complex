import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  pluginsOn();
  setDevMode(true);
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  setDevMode(false);
  delete window.agenticComplex;
});

it.each([
  [KeysGroup, 'hk_quick', ['hk_page_home', 'hk_dance_play']],
])('keeps the rows few change shut, and opens them for a search hit or a link: %o', async (Group, always, folded) => {
  const native = await demoNative();
  const runtime = runtimeView({ ...WIRE_RUNTIME, daily_token_cap: null });
  const open = async (item: string | null) => {
    render(<SettingsHost native={native} runtime={runtime} item={item} hl={item}><Group /></SettingsHost>);
    await screen.findByText((_, e) => e?.id === `set-${always}`);
  };
  await open(null);
  expect(folded.filter((id) => document.getElementById(`set-${id}`))).toEqual([]);
  for (const id of folded) {
    cleanup();
    await open(id);
    expect(document.getElementById(`set-${id}`), id).not.toBeNull();
  }
});

it('shows the keys of 舞蹈 while it is off, and takes no change of them', async () => {
  const native = await demoNative();
  for (const on of [true, false]) {
    setPlugins({ [pluginKey('dance')]: on });
    render(<SettingsHost native={{ ...native, saved: { ...native.saved, [pluginKey('dance')]: on } }} hl="hk_dance_play"><KeysGroup /></SettingsHost>);
    await screen.findByText((_, e) => e?.id === 'set-hk_dance_play');
    for (const id of ['hk_song_toggle', 'hk_dance_play']) {
      const row = document.getElementById(`set-${id}`)!;
      expect([row.getAttribute('aria-disabled'), row.title.includes('「舞蹈」已关闭')], id).toEqual(on ? [null, false] : ['true', true]);
    }
    expect(document.getElementById('set-hk_quick')!.getAttribute('aria-disabled')).toBeNull();
    cleanup();
  }
});

it.each([
  [GeneralGroup, ['n_done', 'n_remind']],
  [() => <CharGroup tab="render" />, ['rnd.scale', 'rnd.sharpen']],
])('shows the notice kinds and the custom quality rows without a click: %o', async (Group, ids) => {
  render(<SettingsHost native={await demoNative()}><Group /></SettingsHost>);
  for (const id of ids) await screen.findByText((_, e) => e?.id === `set-${id}`);
});
