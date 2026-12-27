import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { OperatorProps } from '../../src/pages/character/Operator';
import { OperatorPage, SI } from './operatorPage';
import { WithQuery } from './withQuery';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
});

const Op = (over: Partial<OperatorProps>) => <OperatorPage pane="look" roster={[{ ...SI, weaponShown: true }]} {...over} />;
const weapon = () => screen.getByRole('switch', { name: '显示武器' });

describe('角色页 · 武器', () => {
  it('sits under the wardrobe, and a character without a weapon has no such row', () => {
    const { rerender } = render(<Op />, { wrapper: WithQuery });
    expect(within(screen.getByRole('region', { name: '角色外观' })).getByRole('switch', { name: '显示武器' })).toBeTruthy();
    // Nothing to switch between until she wears a mod with settings.
    expect(screen.queryByRole('tablist', { name: '角色页签' })).toBeNull();
    rerender(<Op roster={[SI]} />);
    expect(screen.queryByRole('switch', { name: '显示武器' })).toBeNull();
  });

  it('keeps the last click while an earlier one is answered', async () => {
    const pending: Array<() => void> = [];
    const set = vi.spyOn(bridge.avatar, 'setWeapon').mockImplementation(() => new Promise<void>((ok) => void pending.push(ok)));
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(weapon());
    fireEvent.click(weapon());
    fireEvent.click(weapon());
    expect(set.mock.calls.map((c) => c[1])).toEqual([false, true, false]);
    pending[0]!();
    pending[1]!();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(weapon().getAttribute('aria-checked')).toBe('false');
  });

  it('goes back to what she reported when the switch fails', async () => {
    vi.spyOn(bridge.avatar, 'setWeapon').mockRejectedValueOnce({ code: 'failed', detail: '与角色的连接已断开' });
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(weapon());
    await waitFor(() => expect(toast).toHaveBeenCalledWith('武器显示未更改：与角色的连接已断开', { severity: 'danger', about: ['weapon:si'] }));
    await waitFor(() => expect(weapon().getAttribute('aria-checked')).toBe('true'));
  });
});
