// 内核 › 用量上限: agentd's global daily caps, read from and saved through PUT /character/runtime.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { WireRuntimePublic } from '../../src/domain/wire';
import { PERMISSIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeView, SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { diagView } from '../../src/pages/settings/diag';
import { runtimeBody } from '../../src/pages/settings/fields';
import { KernelGroup } from '../../src/pages/settings/groups/Kernel';
import { useSettingsModel } from '../../src/pages/settings/model';
import type { Native } from '../../src/pages/settings/native';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const WIRE: WireRuntimePublic = { ...WIRE_RUNTIME, daily_budget_usd: 5, daily_token_cap: null, unpriced_usd_per_mtok: { input: 3, output: 15 } };

let native: Native;
let diag = diagView(null);
let request: MockInstance<AgenticComplexBridge['agentd']['request']>;

function Harness({ children }: { children: ReactNode }) {
  const model = useSettingsModel({}, { native, runtime: WIRE });
  const runtime = runtimeView(WIRE);
  const ctx: SettingsCtxValue = {
    model, ro: false, agentdOff: false, hl: null, demo: null, item: null,
    caps: window.agenticComplex!.capabilities, native, runtime, runtimeChecking: false,
    recheckRuntime: async () => runtime, models: null, diag,
    blacklist: null, scopes: [], reload: () => {}, perms: PERMISSIONS,
    recheckPerms: async () => 'granted', goRow: () => {}, goPage: () => {},
  };
  return <SettingsCtx.Provider value={ctx}>{children}</SettingsCtx.Provider>;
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

describe('settings › 内核 › 用量上限', () => {
  it("shows today's use before each cap: a quota bar against a set cap, the amount alone without one, and the 80% mark", () => {
    const usage = { calls: 9, input_tokens: 600_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 10_000, output_tokens: 90_000, cost_usd: 4.0, unpriced: 0, estimated_usd: 0.12 };
    diag = diagView({ budget: { screenshots: null, redactions: null, model: { ...usage, by_call: {}, by_channel: {} } } });
    try {
      render(<Harness><KernelGroup /></Harness>);
      const usd = screen.getByRole('meter', { name: '今日已用费用' });
      expect(usd.getAttribute('aria-valuenow')).toBe('82');
      expect(usd.closest('[data-near]')).not.toBeNull();
      expect(screen.getByLabelText('今日已用费用 $4.12')).toBeTruthy();
      expect(screen.queryByRole('meter', { name: '今日已用 Token' })).toBeNull();
      expect(screen.getByLabelText('今日已用 Token 700k')).toBeTruthy();
    } finally {
      diag = diagView(null);
    }
  });

  it('shows the saved caps, an empty one as no cap', () => {
    render(<Harness><KernelGroup /></Harness>);
    expect(screen.getByRole('region', { name: '用量上限' })).toBeTruthy();
    expect((screen.getByRole('spinbutton', { name: '每日费用上限' }) as HTMLInputElement).value).toBe('5');
    const tokens = screen.getByRole('spinbutton', { name: '每日 Token 上限' }) as HTMLInputElement;
    expect(tokens.value).toBe('');
    expect(tokens.placeholder).toBe('不限');
  });

  it('saves daily_budget_usd as a number and an emptied field as null', async () => {
    render(<Harness><KernelGroup /></Harness>);
    await type('每日费用上限', '12.5');
    await type('每日费用上限', '');
    await type('每日 Token 上限', '2000000');
    expect(puts()).toEqual([{ daily_budget_usd: 12.5 }, { daily_budget_usd: null }, { daily_token_cap: 2000000 }]);
  });

  it('keeps the unpriced rate folded and saves both halves of it together', async () => {
    render(<Harness><KernelGroup /></Harness>);
    expect(screen.queryByRole('spinbutton', { name: '未计价模型输入单价' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /未计价模型估价/ })));
    expect((screen.getByRole('spinbutton', { name: '未计价模型输出单价' }) as HTMLInputElement).value).toBe('15');
    await type('未计价模型输入单价', '4');
    expect(puts()).toEqual([{ unpriced_usd_per_mtok: { input: 4, output: 15 } }]);
    expect(runtimeBody(WIRE, { unpricedOut: 20 })).toEqual({ unpriced_usd_per_mtok: { input: 3, output: 20 } });
  });
});
