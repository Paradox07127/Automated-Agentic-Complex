// ⌘K by keyboard: the combobox names the selected option for screen readers, and ↑ ↓ keep it in view.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createFakeBridge } from '../../src/bridge/fake';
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
    expect([...legend.querySelectorAll('[data-item]')].map((item) => [[...item.querySelectorAll('kbd')].map((k) => k.textContent), item.textContent?.replace(/^[↑↓↩Esc]+/, '')])).toEqual([
      [['↑', '↓'], '选择'],
      [['↩'], '打开'],
      [['Esc'], '关闭'],
    ]);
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
      await waitFor(() => expect(save).toHaveBeenCalledWith({ 'plugins.daily_brief': true }));
      expect(await screen.findByText(/^已开启「每日简报.*」，重启后台服务后生效$/)).toBeTruthy();
    } finally {
      delete window.agenticComplex;
    }
  });
});
