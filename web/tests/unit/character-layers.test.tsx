import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CharacterEntry, AgenticComplexBridge } from '../../src/bridge/protocol';
import { CHARACTER_LAYERS, CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { SizeRow } from '../../src/pages/settings/groups/Character';
import { WithQuery } from './withQuery';

const noop = () => {};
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

const si = (layers?: CharacterEntry['layers']): CharacterEntry => ({
  id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: CHARACTER_LOOKS.si ?? [], ...(layers ? { layers } : {}),
});

function Op(over: Partial<OperatorProps> = {}) {
  return (
    <Operator
      {...pageProps}
      roster={[si(CHARACTER_LAYERS.map((l) => ({ ...l, visible: true })))]}
      current="si"
      sw={{ state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop }}
      offline={false}
      backoff={null}
      onRestart={noop}
      actions={MOTIONS}
      motionsError={null}
      onRetryMotions={noop}
      charState={STATE_WITH_CAUSES}
      toast={noop}
      pane="look"
      {...over}
    />
  );
}

describe('角色页 · 服装分层', () => {
  it('keeps the first switch when a second click comes before the first request settles', async () => {
    const pending: Array<{ ok: () => void; fail: () => void }> = [];
    const set = vi.spyOn(bridge.avatar, 'setLayers').mockImplementation(
      () => new Promise<void>((ok, fail) => void pending.push({ ok, fail: () => fail({ code: 'failed' }) })),
    );
    render(<Op />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    hide('披风');
    pending[0]!.ok();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(set).toHaveBeenLastCalledWith('si', { hide: ['cape'], show: [] });
    pending[1]!.ok();
    await waitFor(() => expect(layer('披风').getAttribute('aria-checked')).toBe('false'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('false');
  });

  it('still sends a waiting click of the character left behind, after a click on the one she became', async () => {
    const pending: Array<() => void> = [];
    const set = vi.spyOn(bridge.avatar, 'setLayers').mockImplementation(() => new Promise<void>((ok) => void pending.push(ok)));
    const ce: CharacterEntry = { ...si([{ id: 'hat', name: '帽子', visible: true }]), id: 'ce', name: '示例丙' };
    const roster = [si(CHARACTER_LAYERS.map((l) => ({ ...l, visible: true }))), ce];
    const { rerender } = render(<Op roster={roster} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    hide('披风');
    rerender(<Op roster={roster} current="ce" />);
    hide('帽子');
    pending[0]!();
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(set).toHaveBeenLastCalledWith('si', { hide: ['cape'], show: [] });
    pending[1]!();
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(set).toHaveBeenLastCalledWith('ce', { hide: ['hat'], show: [] });
  });

  it('shows what the avatar reported when a switch fails', async () => {
    vi.spyOn(bridge.avatar, 'setLayers').mockRejectedValueOnce({ code: 'failed' });
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('服装分层未完成：角色没有回应，请确认角色在桌面上运行后重试', { severity: 'danger' }));
    hide('披风');
    await waitFor(() => expect(layer('披风').getAttribute('aria-checked')).toBe('false'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('true');
  });

  it('changes only the layer clicked, so a layer hidden under another appearance stays hidden', async () => {
    const set = vi.spyOn(bridge.avatar, 'setLayers');
    const { rerender } = render(<Op roster={[si([{ id: 'coat', name: '外套', visible: true }])]} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    await waitFor(() => expect(set).toHaveBeenCalledWith('si', { hide: ['coat'], show: [] }));
    // She now wears an appearance whose only layer is the cape.
    rerender(<Op roster={[si([{ id: 'cape', name: '披风', visible: true }])]} />);
    hide('披风');
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('si', { hide: ['cape'], show: [] }));
  });

  it('undoes a click with a second one before the first answers, and shows the asked state meanwhile', async () => {
    const pending: Array<() => void> = [];
    const set = vi.spyOn(bridge.avatar, 'setLayers').mockImplementation(() => new Promise<void>((ok) => void pending.push(ok)));
    render(<Op />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    fireEvent.click(layer('外套'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(layer('外套'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('true');
    pending[0]!();
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set).toHaveBeenLastCalledWith('si', { hide: [], show: ['coat'] });
    pending[1]!();
    await waitFor(() => expect(layer('外套').getAttribute('aria-checked')).toBe('true'));
  });
});

describe('设置 · 画面 · 大小', () => {
  const slider = () => screen.getByRole('slider', { name: '角色大小' }) as HTMLInputElement;

  it('goes back to the old size and says why when the shell refuses it', async () => {
    vi.spyOn(bridge.avatar, 'setScale').mockRejectedValueOnce({ code: 'failed' });
    const toast = vi.fn();
    render(<SizeRow toast={toast} offline={false} />);
    await waitFor(() => expect(slider().value).toBe('100'));
    fireEvent.change(slider(), { target: { value: '150' } });
    expect(slider().value).toBe('150');
    await waitFor(() => expect(slider().value).toBe('100'));
    expect(toast).toHaveBeenCalledWith('调整角色大小未能完成：角色没有响应，请在托盘菜单点「重启后台服务与角色」后再试', { severity: 'danger' });
  });
});
