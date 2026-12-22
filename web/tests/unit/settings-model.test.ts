import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { kernelBreak, kernelFix, kernelNodes } from '../../src/features/kernel';
import { fromRuntimePublic } from '../../src/domain';
import { WIRE_RUNTIME } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import { runtimeBody } from '../../src/pages/settings/fields';
import { useSettingsModel } from '../../src/pages/settings/model';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('KernelChain', () => {
  it('does not ask for native CLI login when the saved runtime uses an API key', () => {
    const installed = { ...WIRE_RUNTIME.installed_runtimes[0]!, backend: 'codex' as const,
      entry_supported: true, boundary_verified: null, authenticated: false };
    const runtime = fromRuntimePublic({ ...WIRE_RUNTIME, backend: 'codex', auth_source: 'api_key',
      ready: true, error: null, selected_runtime: installed }).runtimes.find((r) => r.id === 'codex')!;
    expect(runtime.authenticated).toBeNull();
    expect(kernelBreak(runtime)).toBe(-1);
  });

  it('says the engine is still being looked for while the first discovery scan runs, and offers no install fix yet', () => {
    const runtime = fromRuntimePublic({ ...WIRE_RUNTIME, installed_runtimes: [], installed_runtimes_pending: true, selected_runtime: null,
      available_backends: [{ id: 'codex', title: 'Codex', available: false, reason: 'runtime_missing' }] }).runtimes.find((r) => r.id === 'codex')!;
    expect(kernelNodes(runtime)[0]!.sub).toBe('正在检测本地 AI 引擎…');
    expect(kernelFix(runtime)).toBeNull();
  });
});

describe('runtimeBody kernel switch', () => {
  it('gives a newly picked kernel its own runtime source', () => {
    const pi = { ...WIRE_RUNTIME, backend: 'pi' as const, runtime_source: 'bundled' as const };
    expect(runtimeBody(pi, { kernel: 'codex' })).toMatchObject({ backend: 'codex', runtime_source: 'local' });
    expect(runtimeBody(WIRE_RUNTIME, { kernel: 'pi' })).toMatchObject({ backend: 'pi', runtime_source: 'bundled' });
    expect(runtimeBody(pi, { kernel: 'pi', runsrc: 'local' })).toEqual({ runtime_source: 'local' });
  });

  it('leaves the in-app login of Codex or Claude Code for the model account when Pi is picked', () => {
    for (const backend of ['codex', 'claude'] as const)
      expect(runtimeBody({ ...WIRE_RUNTIME, backend, auth_source: 'product_login' }, { kernel: 'pi' })).toMatchObject({ backend: 'pi', auth_source: 'api_key' });
    expect(runtimeBody({ ...WIRE_RUNTIME, auth_source: 'existing_login' }, { kernel: 'pi' })).not.toHaveProperty('auth_source');
  });

  it('gives an ACP agent the local source, its own login and no provider', () => {
    const pi = { ...WIRE_RUNTIME, backend: 'pi' as const, runtime_source: 'bundled' as const, auth_source: 'api_key' as const, provider: 'anthropic' };
    expect(runtimeBody(pi, { kernel: 'acp', acpAgent: 'claude-acp', acpLauncher: 'npx' })).toEqual({
      backend: 'acp',
      runtime_source: 'local',
      auth_source: 'existing_login',
      provider: '',
      acp_agent: 'claude-acp',
      acp_launcher: 'npx',
    });
    // Only DeepSeek Harness keeps another auth source: a picked agent drops the one left from it.
    expect(runtimeBody({ ...pi, auth_source: 'existing_login' }, { kernel: 'acp', acpAgent: 'deepseek-harness', acct: 'api_key' })).toMatchObject({ auth_source: 'api_key' });
    expect(runtimeBody({ ...WIRE_RUNTIME, backend: 'acp', acp_agent: 'deepseek-harness', auth_source: 'api_key' }, { acpAgent: 'claude-acp' }))
      .toMatchObject({ acp_agent: 'claude-acp', auth_source: 'existing_login' });
  });
});

it('changes scope, limits, tools and retention without returning a saved executable; a new selection still sends its handle', () => {
  const current = { ...WIRE_RUNTIME, executable: '/opt/bin/codex' };
  expect(runtimeBody(current,{ scope:'scope-new', maxCost:2, archive:'7d' }))
    .toEqual({ scope_id:'scope-new',max_budget_usd:2,history_retention:'7d' });
  const handle = { handle:'fresh-picker-handle', displayName:'codex' };
  expect(runtimeBody(current,{ exe:'codex' },{ exe:handle })).toEqual({ executable:handle });
});

it('saves a move back to the saved value made while the move before it is still saving', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const held: Array<() => void> = [];
  const save = vi.spyOn(bridge.settings, 'save').mockImplementation(() => new Promise((done) => held.push(() => done({ restart: 'none', notApplied: [] }))));
  const native = await demoNative(null);
  const { result } = renderHook(() => useSettingsModel({}, { native, runtime: null, models: null }));
  await waitFor(() => expect(result.current.value('glassAlpha')).toBe(55));
  act(() => void result.current.set('glassAlpha', 70));
  act(() => void result.current.set('glassAlpha', 55));
  await act(async () => held.splice(0).forEach((go) => go()));
  await act(async () => held.splice(0).forEach((go) => go()));
  expect(save.mock.calls.map(([c]) => c)).toEqual([{ glassAlpha: 70 }, { glassAlpha: 55 }]);
  expect(result.current.value('glassAlpha')).toBe(55);
});
