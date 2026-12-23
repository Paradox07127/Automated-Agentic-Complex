import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { MORE_ROWS } from '../../src/pages/character/sections';
import { runtimeView } from '../../src/pages/settings/ctx';
import { BehaviorGroup, RenderGroup } from '../../src/pages/settings/groups/Character';
import { GeneralGroup } from '../../src/pages/settings/groups/General';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { KeysGroup } from '../../src/pages/settings/groups/Keys';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';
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
  [BehaviorGroup, 'beh.steps', [...MORE_ROWS].filter((id) => id.startsWith('beh.'))],
  [KernelGroup, 'capUsd', ['capTokens', 'unpricedIn']],
  [KeysGroup, 'hk_quick', ['hk_main', 'hk_cmdk']],
])('keeps the rows few change shut, and opens them for a search hit or a link: %o', async (Group, always, folded) => {
  const native = await demoNative(null);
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

it.each([
  [GeneralGroup, ['n_done', 'n_remind']],
  [RenderGroup, ['rnd.scale', 'rnd.sharpen']],
])('shows the notice kinds and the custom quality rows without a click: %o', async (Group, ids) => {
  render(<SettingsHost native={await demoNative(null)}><Group /></SettingsHost>);
  for (const id of ids) await screen.findByText((_, e) => e?.id === `set-${id}`);
});
