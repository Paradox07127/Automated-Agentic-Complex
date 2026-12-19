// 角色页「服装分层」每层一行 显示 | 隐藏，调 avatar.setLayers；「全部显示」一次显示全部；导入的外观在外观行里标 MOD。
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CharacterEntry, AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { ROSTER_KEY } from '../../src/data/roster';
import { CHARACTER_LAYERS, CHARACTER_LOOKS } from '../../src/mock/fixtures';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { SizeRow } from '../../src/pages/settings/groups/Character';
import { WithQuery } from './withQuery';

const lookChanged = vi.hoisted(() => vi.fn());
vi.mock('../../src/features/character/usePreview', async (actual) => ({
  ...(await actual<typeof import('../../src/features/character/usePreview')>()),
  previewLookChanged: lookChanged,
}));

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
  it('draws one switch row per layer and hides coat through avatar.setLayers', async () => {
    const set = vi.spyOn(bridge.avatar, 'setLayers');
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    expect(layer('披风').getAttribute('aria-checked')).toBe('true');
    expect(layer('外套').getAttribute('aria-checked')).toBe('true');
    hide('外套');
    await waitFor(() => expect(set).toHaveBeenCalledWith('si', { hide: ['coat'], show: [] }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已隐藏「外套」'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('false');
    // The stage preview shows again, so it draws her without the coat.
    expect(lookChanged).toHaveBeenCalledTimes(1);
  });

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

  it('shows what the avatar reported when a switch fails', async () => {
    vi.spyOn(bridge.avatar, 'setLayers').mockRejectedValueOnce({ code: 'failed' });
    const toast = vi.fn();
    render(<Op toast={toast} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    hide('外套');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('服装分层未完成：角色渲染进程无响应', { severity: 'danger' }));
    hide('披风');
    await waitFor(() => expect(layer('披风').getAttribute('aria-checked')).toBe('false'));
    expect(layer('外套').getAttribute('aria-checked')).toBe('true');
  });

  it('has no layer options without layers', () => {
    render(<Op roster={[si()]} />, { wrapper: WithQuery });
    expect(screen.queryByRole('tab', { name: '分层' })).toBeNull();
    expect(screen.queryByRole('group', { name: '服装分层' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '外套' })).toBeNull();
  });

  it('全部显示 sends an empty hidden set, and is off while every layer shows', async () => {
    const set = vi.spyOn(bridge.avatar, 'setLayers');
    const toast = vi.fn();
    render(<Op toast={toast} roster={[si([{ id: 'coat', name: '外套', visible: false }, { id: 'cape', name: '披风', visible: true }])]} />, { wrapper: WithQuery });
    fireEvent.click(screen.getByRole('tab', { name: '分层' }));
    const all = screen.getByRole('button', { name: '全部显示' }) as HTMLButtonElement;
    // The heading carries the key and no count.
    expect(all.closest('[data-stub="FootBar"]')).not.toBeNull();
    fireEvent.click(all);
    await waitFor(() => expect(set).toHaveBeenCalledWith('si', { hide: [], show: ['coat', 'cape'] }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已全部显示'));
    expect(all.getAttribute('aria-disabled')).toBe('true');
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

  it('reads the roster again once she wears another appearance, so 显示 lists its layers', async () => {
    const qc = createQueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    render(
      <QueryClientProvider client={qc}>
        <Op />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(within(screen.getByRole('group', { name: '外观' })).getByRole('button', { name: /^制服/ })).toBeTruthy());
    await new Promise((r) => setTimeout(r, 0));
    // Once on entering 外观, for thumbnails taken since the last read.
    expect(invalidate).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByRole('group', { name: '外观' })).getByRole('button', { name: /^制服/ }));
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ROSTER_KEY });
  });

  it('reads the roster again when the shell says her thumbnails changed, not for another character', async () => {
    let push: ((e: { character: string }) => void) | undefined;
    vi.spyOn(bridge.character, 'onLooks').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    const qc = createQueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    render(
      <QueryClientProvider client={qc}>
        <Op />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
    act(() => push!({ character: 'cedar' }));
    expect(invalidate).toHaveBeenCalledTimes(1);
    act(() => push!({ character: 'si' }));
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenLastCalledWith({ queryKey: ROSTER_KEY });
  });

  it('marks an imported appearance MOD in the wardrobe cells', () => {
    render(<Op />, { wrapper: WithQuery });
    const opts = within(screen.getByRole('group', { name: '外观' })).getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed')).map((o) => o.textContent);
    expect(opts).toEqual(['日常', '制服', '夏装MOD', '野外装MOD']);
  });
});

describe('设置 · 画面 · 大小', () => {
  const slider = () => screen.getByRole('slider', { name: '角色大小' }) as HTMLInputElement;

  it('sets her size from the slider or a typed number, and reads it out once beside the slider', async () => {
    const set = vi.spyOn(bridge.avatar, 'setScale');
    render(<SizeRow toast={vi.fn()} offline={false} />);
    await waitFor(() => expect(slider().value).toBe('100'));
    fireEvent.change(slider(), { target: { value: '125' } });
    await waitFor(() => expect(set).toHaveBeenLastCalledWith(1.25));
    const row = document.querySelector('[data-size-row]')!;
    expect(row.querySelector('output')).toBeNull();
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: '角色大小：125%，点击输入' }));
    const typed = screen.getByRole('spinbutton', { name: '角色大小（50–200）' });
    fireEvent.change(typed, { target: { value: '150' } });
    fireEvent.blur(typed);
    await waitFor(() => expect(set).toHaveBeenLastCalledWith(1.5));
    expect(slider().value).toBe('150');
  });

  it('goes back to the old size and says why when the shell refuses it', async () => {
    vi.spyOn(bridge.avatar, 'setScale').mockRejectedValueOnce({ code: 'failed' });
    const toast = vi.fn();
    render(<SizeRow toast={toast} offline={false} />);
    await waitFor(() => expect(slider().value).toBe('100'));
    fireEvent.change(slider(), { target: { value: '150' } });
    expect(slider().value).toBe('150');
    await waitFor(() => expect(slider().value).toBe('100'));
    expect(toast).toHaveBeenCalledWith('调整角色大小未能完成：角色渲染进程无响应', { severity: 'danger' });
  });
});
