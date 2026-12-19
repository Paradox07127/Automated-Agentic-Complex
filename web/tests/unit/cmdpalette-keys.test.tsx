// ⌘K by keyboard: the combobox names the selected option for screen readers, and ↑ ↓ keep it in view.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CmdPalette } from '../../src/shell/CmdPalette';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { getPlugins } from '../../src/shell/plugins';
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
  it('points aria-activedescendant at the selected option as ↑ ↓ move it', () => {
    mount();
    const input = screen.getByRole('combobox', { name: '命令' });
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.length).toBeGreaterThan(2);
    const selected = () => options.find((o) => o.getAttribute('aria-selected') === 'true')!;
    expect(selected().id).not.toBe('');
    expect(input.getAttribute('aria-activedescendant')).toBe(selected().id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selected()).toBe(options[1]);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    expect(new Set(options.map((o) => o.id)).size).toBe(options.length);
  });

  it('scrolls the newly selected option into view, nearest edge only', () => {
    mount();
    const input = screen.getByRole('combobox', { name: '命令' });
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' });
    expect(scroll.mock.contexts.at(-1)).toBe(options[2]);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(scroll.mock.contexts.at(-1)).toBe(options[1]);
  });

  it('names its keys as key caps under the list: ↑ ↓ select, ↩ open, Esc close', () => {
    mount();
    const legend = screen.getByRole('dialog').querySelector('[data-variant="bar"]')!;
    expect([...legend.querySelectorAll('[data-item]')].map((item) => [[...item.querySelectorAll('kbd')].map((k) => k.textContent), item.textContent?.replace(/^[↑↓↩ESC]+/, '')])).toEqual([
      [['↑', '↓'], '选择'],
      [['↩'], '打开'],
      [['ESC'], '关闭'],
    ]);
  });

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

  it('closes on a press outside the panel, not on one inside it', () => {
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <CmdPalette routes={visibleRoutes(true)} onClose={onClose} />
      </QueryClientProvider>,
    );
    const panel = screen.getByRole('dialog');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '命令' }));
    fireEvent.mouseDown(panel);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(panel.parentElement!.querySelector('[data-part="veil"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('⌘K row keys', () => {
  it('a place and a page that open the same page in 开发者模式 keep keys of their own', () => {
    const hits = paletteItems('diag', visibleRoutes(true), undefined, {}, {}, getPlugins(), { dev: true });
    expect(hits.length).toBeGreaterThan(1);
    expect(new Set(hits.map((h) => h.key)).size).toBe(hits.length);
  });
});

describe('⌘K plug-in switches', () => {
  it('开启 a plug-in saves its switch as its card on 功能 does, and offers the restart', async () => {
    pluginsReset();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    const save = vi.spyOn(window.agenticComplex.settings, 'save');
    try {
      mount();
      fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '每日简报' } });
      const flip = await screen.findByRole('option', { name: /^开启 每日简报/ });
      await act(async () => void fireEvent.click(flip));
      await waitFor(() => expect(save).toHaveBeenCalledWith({ 'plugins.daily_brief': true, 'plugins.screen_awareness': true }));
      expect(await screen.findByText(/^已开启「每日简报.*」，重启后台服务后生效$/)).toBeTruthy();
    } finally {
      delete window.agenticComplex;
    }
  });
});
