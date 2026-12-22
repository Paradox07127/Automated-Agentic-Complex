import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { searchSettings } from '../../src/pages/settings/registry';
import { useSettingsData } from '../../src/pages/settings/useSettingsData';
import type { WireModelSettings } from '../../src/pages/settings/wire';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

const client = () => createQueryClient();

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe("the settings page's diag stream", () => {
  it('keeps a pushed state over an older GET /diag/state that lands after it', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    let push!: (e: { event: string; data: string }) => void;
    vi.spyOn(bridge.diag, 'subscribe').mockImplementation((onEvent) => {
      push = onEvent as typeof push;
      return () => {};
    });
    let land!: () => void;
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation((m, p, b) =>
      m === 'GET' && p === '/diag/state' ? new Promise((res) => (land = () => res({ status: 200, body: { rev: 'old' } } as never))) : real(m, p, b));
    window.agenticComplex = bridge;
    const qc = client();
    renderHook(() => useSettingsData(null), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
    await waitFor(() => expect(land).toBeTypeOf('function'));
    act(() => push({ event: 'state', data: JSON.stringify({ rev: 'new', seq: 7 }) }));
    await act(async () => land());
    expect(qc.getQueryData(DIAG_STATE_KEY)).toEqual({ rev: 'new' });
  });
});

describe("the settings page's ChatGPT sign-in", () => {
  it('reads the model settings again while the browser sign-in is open', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createFakeBridge({ surface: 'main', still: true });
      const real = bridge.agentd.request.bind(bridge.agentd);
      const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (m, p, b) => {
        const r = await real(m, p, b);
        if (m !== 'GET' || p !== '/model/settings') return r;
        const body = r.body as WireModelSettings;
        return { ...r, body: { ...body, chatgpt: { ...body.chatgpt, pending: true } } } as never;
      });
      window.agenticComplex = bridge;
      const qc = client();
      renderHook(() => useSettingsData(null), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
      const reads = () => request.mock.calls.filter((c) => c[0] === 'GET' && c[1] === '/model/settings').length;
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(reads()).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(reads()).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('点击角色 row', () => {
  it('defaults to interaction and saves either choice without a restart', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = fake;
    render(
      <QueryClientProvider client={client()}>
        <SettingsCtx.Provider value={{ item: null } as unknown as SettingsCtxValue}>
          <CharGroup tab="behavior" />
        </SettingsCtx.Provider>
      </QueryClientProvider>,
    );
    const seg = await screen.findByRole('radiogroup', { name: '点击角色' });
    const radios = within(seg).getAllByRole('radio');
    expect(radios.map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['角色互动', 'true'],
      ['打开快速输入', 'false'],
    ]);
    for (const [label, value] of [['打开快速输入', 'quick_input'], ['角色互动', 'interact']] as const) {
      const radio = within(seg).getByRole('radio', { name: label });
      fireEvent.click(radio);
      await waitFor(async () => expect((await fake.settings.read()).saved.avatar_click).toBe(value));
      await waitFor(() => expect(radio.getAttribute('aria-checked')).toBe('true'));
    }
    const row = (await fake.settings.schema()).find((r) => r.id === 'avatar_click');
    expect(row).toMatchObject({ group: '@character', default: 'interact', restart: 'none' });
    expect(searchSettings('点击角色')).toEqual([expect.objectContaining({ id: 'avatar_click', group: 'behavior', section: '常用' })]);
    expect(searchSettings('快速输入').some((r) => r.id === 'avatar_click')).toBe(true);
  });
});
