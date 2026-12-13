import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { QuestionBox } from '../../src/features/approval';
import { NOW, pick, QUESTIONS } from '../../src/mock/fixtures';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { ToastHost } from '../../src/shell/toast';
import { visibleRoutes } from '../../src/shell/registry';
import { Q1 } from '../../src/mock/fixtures/ids';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('⌘K actions', () => {
  it('the action group offers 快速输入 and 免打扰', () => {
    const actions = paletteItems('', visibleRoutes(true), undefined).filter((i) => i.group === '动作');
    expect(actions.map((a) => a.label)).toEqual(expect.arrayContaining(['快速输入', '免打扰 30 分钟']));
    expect(paletteItems('免打扰', visibleRoutes(true), undefined).map((i) => i.label)).toContain('免打扰 30 分钟');
  });

  it('runs them through the same agentd calls as the overview menu', async () => {
    const spy = vi.spyOn(getBridge().agentd, 'request');
    const client = createQueryClient();
    for (const name of ['快速输入', '免打扰 30 分钟']) {
      const ui = render(
        <QueryClientProvider client={client}>
          <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
        </QueryClientProvider>,
      );
      await act(async () => fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(name) })));
      ui.unmount();
    }
    // 快速输入 goes through the native op, never an agentd route.
    expect(spy.mock.calls.filter(([, p]) => p === '/desktop/quick-input')).toEqual([]);
    // 免打扰 sends agentd's PUT /observation/quiet with an epoch-second deadline 30 minutes out.
    const quiet = spy.mock.calls.find(([m, p]) => m === 'PUT' && p === '/observation/quiet');
    const until = (quiet?.[2] as { until: number } | undefined)?.until;
    expect(until).toBeGreaterThanOrEqual(Math.floor((NOW + 30 * 60_000) / 1000));
    // Seconds, not milliseconds: an epoch-ms value would be ~1.8e12.
    expect(until).toBeLessThan(2e10);
  });

  it('calls the state 免打扰 in its toast, never 安静', async () => {
    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
        <ToastHost />
      </QueryClientProvider>,
    );
    await act(async () => fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /免打扰 30 分钟/ })));
    const said = [...document.querySelectorAll('[data-kind] > *')].map((t) => t.textContent ?? '');
    expect(said.some((t) => t.includes('免打扰'))).toBe(true);
    expect(said.filter((t) => t.includes('安静'))).toEqual([]);
  });
});

describe('QuestionBox next to another primary', () => {
  it('secondaryEmphasis turns 提交回答 into a secondary button', () => {
    render(<QuestionBox question={pick(QUESTIONS, Q1)} now={NOW} secondaryEmphasis />);
    fireEvent.change(screen.getByLabelText('写下回答'), { target: { value: '单列' } });
    expect(screen.getByRole('button', { name: '提交回答' }).getAttribute('data-variant')).toBe('secondary');
  });
});
