import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { pluginsOn, pluginsReset } from './plugins';
import { SettingsHost } from './settingsHarness';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const type = async (label: string, value: string) => {
  const input = screen.getByRole('spinbutton', { name: label });
  fireEvent.change(input, { target: { value } });
  await act(async () => fireEvent.blur(input));
};

it('saves a daily cap, refuses one of 0 or less with the reason, and takes an emptied one as none', async () => {
  const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
  const wire = { ...WIRE_RUNTIME, daily_budget_usd: 5, daily_token_cap: null, unpriced_usd_per_mtok: { input: 3, output: 15 } };
  render(
    <SettingsHost native={await demoNative(null)} runtime={runtimeView(wire)}>
      <KernelGroup />
    </SettingsHost>,
  );
  await type('每日费用上限', '-5');
  await type('每日 Token 上限', '0');
  for (const id of ['capUsd', 'capTokens']) expect(document.querySelector(`[data-row="${id}"]`)!.textContent).toContain('未保存：上限要大于 0');
  await type('每日费用上限', '12.5');
  await type('每日费用上限', '');
  await type('每日 Token 上限', '2000000');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /未计价模型估价/ })));
  await type('未计价模型输入单价', '4');
  expect(request.mock.calls.filter(([method, path]) => method === 'PUT' && path === '/character/runtime').map((c) => c[2])).toEqual([
    { daily_budget_usd: 12.5 },
    { daily_budget_usd: null },
    { daily_token_cap: 2000000 },
    { unpriced_usd_per_mtok: { input: 4, output: 15 } },
  ]);
});
