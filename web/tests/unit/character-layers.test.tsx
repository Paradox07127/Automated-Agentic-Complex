import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { CHARACTER_LAYERS } from '../../src/mock/fixtures';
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

/** A layer's 开 / 关 switch: checked while the layer shows. */
const layer = (name: string) => within(screen.getByRole('group', { name: '服装分层' })).getByRole('switch', { name });
/** Turns a layer off, clicking its switch only while it is on. */
const hide = (name: string) => {
  const s = layer(name);
  if (s.getAttribute('aria-checked') === 'true') fireEvent.click(s);
};

const Op = (over: Partial<OperatorProps>) => <OperatorPage pane="look" roster={[{ ...SI, layers: CHARACTER_LAYERS.map((l) => ({ ...l, visible: true })) }]} {...over} />;

describe('角色页 · 服装分层', () => {
  it('keeps the first switch when a second click comes before the first request settles', async () => {
    const pending: Array<() => void> = [];
    const set = vi.spyOn(bridge.avatar, 'setLayers').mockImplementation(() => new Promise<void>((ok) => void pending.push(ok)));
    render(<Op />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    hide('披风');
    pending[0]!();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(set).toHaveBeenLastCalledWith('si', { hide: ['cape'], show: [] });
    pending[1]!();
    await waitFor(() => expect(layer('披风').getAttribute('aria-checked')).toBe('false'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('false');
  });

  it('shows what the avatar reported when a switch fails', async () => {
    vi.spyOn(bridge.avatar, 'setLayers').mockRejectedValueOnce({ code: 'failed', detail: '与角色的连接已断开' });
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('服装分层未完成：与角色的连接已断开', { severity: 'danger' }));
    hide('披风');
    await waitFor(() => expect(layer('披风').getAttribute('aria-checked')).toBe('false'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('true');
  });
});
