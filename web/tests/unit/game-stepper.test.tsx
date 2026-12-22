import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Stepper } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Stepper number', () => {
  it('↑ after typing a number steps from the typed number, not the committed value', () => {
    const onChange = vi.fn();
    render(<Stepper label="权重" value={10} min={0} max={100} step={1} onChange={onChange} />);
    const input = screen.getByRole('spinbutton', { name: '权重' });
    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(51);
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('Stepper list', () => {
  const OPTIONS = Array.from({ length: 12 }, (_, k) => ({ value: `v${k}`, label: `值 ${k + 1}` }));

  it('opening the list and moving through it scrolls the active option into view', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<Stepper label="档位" options={OPTIONS} value="v10" />);
    fireEvent.click(screen.getByRole('button', { name: /档位/, expanded: false }));
    const list = screen.getByRole('listbox', { name: '档位' });
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' });
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('option', { name: /值 11/ }));
    fireEvent.keyDown(list, { key: 'Home' });
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole('option', { name: /值 1$/ }));
  });

  it('turning disabled while the list is open closes it', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const view = render(<Stepper label="档位" options={OPTIONS} value="v2" />);
    fireEvent.click(screen.getByRole('button', { name: /档位/, expanded: false }));
    expect(screen.getByRole('listbox')).toBeTruthy();
    act(() => void view.rerender(<Stepper label="档位" options={OPTIONS} value="v2" disabled />));
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
