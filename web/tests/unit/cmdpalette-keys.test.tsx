import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getBridge } from '../../src/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { ToastHost } from '../../src/shell/toast';
import { visibleRoutes } from '../../src/shell/registry';
import { pluginsOn, pluginsReset } from './plugins';

const scroll = vi.fn();

beforeEach(() => {
  pluginsOn();
  Element.prototype.scrollIntoView = scroll;
  scroll.mockClear();
});
afterEach(() => {
  cleanup();
  pluginsReset();
});

const mount = () =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <CmdPalette routes={visibleRoutes(true)} onClose={() => {}} />
      <ToastHost />
    </QueryClientProvider>,
  );

describe('⌘K keyboard selection', () => {
  it('Enter runs the action picked by arrow even after search hits land above it', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      const res = await real(method, path, body, headers);
      if (method !== 'GET' || path !== '/agent/tasks') return res;
      await gate;
      const tasks = (res.body as { tasks: Array<{ title: string }> }).tasks;
      return { ...res, body: { tasks: tasks.map((r) => ({ ...r, title: `快速输入 ${r.title}` })) } };
    });
    const quick = vi.spyOn(bridge.app, 'openQuickInput').mockResolvedValue(undefined);
    try {
      mount();
      const input = screen.getByRole('combobox', { name: '命令' });
      fireEvent.change(input, { target: { value: '快速输入' } });
      // Down onto 直接做's first row and back up: the arrows picked 快速输入.
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { selected: true }).textContent).toMatch(/^快速输入/);
      await act(async () => release());
      await screen.findAllByRole('option', { name: /^快速输入 .*任务/ });
      await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
      expect(quick).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
      quick.mockRestore();
    }
  });

  it('tells a screen reader the page behind is out of reach while it is open', () => {
    mount();
    expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true');
  });

  it('lists 动作生成 once, and ArrowDown moves past it', () => {
    mount();
    const input = screen.getByRole('combobox', { name: '命令' });
    fireEvent.change(input, { target: { value: '生成' } });
    const rows = screen.getAllByRole('option');
    // Its place row: label and page, the selected row with ↩ after them.
    expect(rows.filter((r) => /^动作生成角色↩?$/.test(r.textContent ?? ''))).toHaveLength(1);
    expect(screen.getByRole('option', { selected: true })).toBe(rows[0]);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true })).toBe(rows[1]);
  });
});
