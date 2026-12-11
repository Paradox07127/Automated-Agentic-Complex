// ⌘K by keyboard: the combobox names the selected option for screen readers, and ↑ ↓ keep it in view.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { CmdPalette } from '../../src/shell/CmdPalette';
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
});
