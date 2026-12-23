// AI 引擎 › 用量上限: agentd's global daily caps, read from and saved through PUT /character/runtime.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import type { Native } from '../../src/pages/settings/native';
import { pluginsOn, pluginsReset } from './plugins';
import { openSteps, SettingsHost } from './settingsHarness';

beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const WIRE: WireRuntimePublic = { ...WIRE_RUNTIME, daily_budget_usd: 5, daily_token_cap: null, unpriced_usd_per_mtok: { input: 3, output: 15 } };

let native: Native;
let diag = diagView(null);
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

function Harness({ children }: { children: ReactNode }) {
  return (
    <SettingsHost native={native} runtime={runtimeView(WIRE)} diag={diag}>
      {children}
    </SettingsHost>
  );
}

beforeEach(async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  native = await demoNative(null);
  request = vi.spyOn(window.agenticComplex.agentd, 'request');
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const type = async (label: string, value: string) => {
  const input = screen.getByRole('spinbutton', { name: label });
  fireEvent.change(input, { target: { value } });
  await act(async () => fireEvent.blur(input));
};
const puts = () => request.mock.calls.filter((c) => c[0] === 'PUT' && c[1] === '/character/runtime').map((c) => c[2]);

describe('settings › AI 引擎 › 用量上限', () => {
  it('saves daily_budget_usd as a number and an emptied field as null', async () => {
    render(<Harness><KernelGroup /></Harness>);
    openSteps();
    await type('每日费用上限', '12.5');
    await type('每日费用上限', '');
    await type('每日 Token 上限', '2000000');
    expect(puts()).toEqual([{ daily_budget_usd: 12.5 }, { daily_budget_usd: null }, { daily_token_cap: 2000000 }]);
  });

  it('refuses a cap of 0 or less with the reason under its row, and saves a valid one as before', async () => {
    render(<Harness><KernelGroup /></Harness>);
    openSteps();
    const row = (id: string) => document.querySelector(`[data-row="${id}"]`)!.textContent;
    await type('每日费用上限', '-5');
    await type('每日 Token 上限', '0');
    expect(puts()).toEqual([]);
    expect(row('capUsd')).toContain('未保存：上限要大于 0');
    expect(row('capTokens')).toContain('未保存：上限要大于 0');
    await type('每日费用上限', '3');
    expect(puts()).toEqual([{ daily_budget_usd: 3 }]);
    expect(row('capUsd')).not.toContain('未保存');
  });

  it('takes the refusal down once the box is entered or edited again, also when it ends empty or on the saved value', async () => {
    render(<Harness><KernelGroup /></Harness>);
    openSteps();
    const row = (id: string) => document.querySelector(`[data-row="${id}"]`)!.textContent;
    // No token cap saved: the refused box is already empty, so going into it is all the user can do.
    await type('每日 Token 上限', '-5');
    expect(row('capTokens')).toContain('未保存：上限要大于 0');
    const tokens = screen.getByRole('spinbutton', { name: '每日 Token 上限' });
    await act(async () => fireEvent.focus(tokens));
    expect(row('capTokens')).not.toContain('未保存');
    await act(async () => fireEvent.blur(tokens));
    // $5 saved: refused with Enter, then emptied and typed back to 5.
    const usd = screen.getByRole('spinbutton', { name: '每日费用上限' });
    const enter = async (value: string) => {
      fireEvent.change(usd, { target: { value } });
      await act(async () => fireEvent.keyDown(usd, { key: 'Enter' }));
    };
    await enter('0');
    expect(row('capUsd')).toContain('未保存：上限要大于 0');
    fireEvent.change(usd, { target: { value: '' } });
    expect(row('capUsd')).not.toContain('未保存');
    await enter('5');
    expect(row('capUsd')).not.toContain('未保存');
    expect(puts()).toEqual([]);
  });

  it('keeps the unpriced rate folded and saves both halves of it together', async () => {
    render(<Harness><KernelGroup /></Harness>);
    openSteps();
    expect(screen.queryByRole('spinbutton', { name: '未计价模型输入单价' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /未计价模型估价/ })));
    expect((screen.getByRole('spinbutton', { name: '未计价模型输出单价' }) as HTMLInputElement).value).toBe('15');
    await type('未计价模型输入单价', '4');
    expect(puts()).toEqual([{ unpriced_usd_per_mtok: { input: 4, output: 15 } }]);
    expect(runtimeBody(WIRE, { unpricedOut: 20 })).toEqual({ unpriced_usd_per_mtok: { input: 3, output: 20 } });
  });
});
