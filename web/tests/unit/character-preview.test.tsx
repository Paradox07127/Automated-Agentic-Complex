// Live preview of the character page: the stage's rect goes to avatar.preview.show; overlays, blocks and unmounting hide it.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { ModSettings } from '../../src/pages/character/ModSettings';
import type { ModSettingRow } from '../../src/pages/character/modSettingsTable';
import { useLivePreview } from '../../src/features/character/usePreview';
import { MODAL_ROOT_ID } from '../../src/ui';
import { WithQuery } from './withQuery';

function Probe({ action, blocked = false, character = 'si', request }: { action?: string; blocked?: boolean; character?: string; request?: number }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const preview = useLivePreview(el, { character, action, blocked, request });
  return <><div ref={setEl} data-testid="stage" data-live={preview.phase === 'live' || undefined} data-progress={preview.progress ?? undefined} />
    {preview.phase === 'failed' && <button onClick={preview.retry}>重试预览</button>}</>;
}

const RECT = { x: 40, y: 120, width: 600, height: 360, top: 120, left: 40, right: 640, bottom: 480, toJSON: () => ({}) } as DOMRect;
// The preview reports once per animation frame; cases that check nothing more happened run frames by hand.
const fakeFrames = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
/** `n` animation frames, each in its own act so a frame's state change renders before the next frame. */
async function frames(n: number) {
  for (let i = 0; i < n; i++) await act(() => vi.advanceTimersByTimeAsync(16));
}
let show: Mock<(at: PreviewPlacement) => Promise<boolean>>;
let hide: Mock<() => Promise<void>>;

beforeEach(() => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  show = vi.fn(async (_at: PreviewPlacement) => true);
  hide = vi.fn(async () => {});
  window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, preview: { ...bridge.avatar.preview, show, hide } } };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'stage' ? RECT : ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect);
  });
  const root = document.createElement('div');
  root.id = MODAL_ROOT_ID;
  document.body.append(root);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.getElementById(MODAL_ROOT_ID)?.remove();
  delete window.agenticComplex;
});

describe('useLivePreview', () => {
  it('shows over a layer that fills the window at 175 %, whose fractional edge passes the whole innerWidth and innerHeight', async () => {
    // 1385 DIP × 1.75 is 2423.75 device px: the layout keeps 1385.14 CSS px, innerWidth says 1385.
    const layer = document.createElement('div');
    layer.dataset.previewLayer = '';
    const right = window.innerWidth + 0.5, bottom = window.innerHeight + 0.5;
    layer.getBoundingClientRect = () => ({ x: 0, y: 0, width: right, height: bottom, top: 0, left: 0, right, bottom, toJSON: () => ({}) }) as DOMRect;
    document.body.append(layer);
    try {
      render(<Probe />, { wrapper: WithQuery });
      await waitFor(() => expect(show).toHaveBeenCalledWith({ x: 0, y: 0, w: Math.round(right), h: Math.round(bottom) }));
    } finally {
      layer.remove();
    }
  });

  it('hides a layer the window cuts off by more than a pixel', async () => {
    const layer = document.createElement('div');
    layer.dataset.previewLayer = '';
    const right = window.innerWidth + 1.5;
    layer.getBoundingClientRect = () => ({ x: 0, y: 64, width: right, height: 600, top: 64, left: 0, right, bottom: 664, toJSON: () => ({}) }) as DOMRect;
    document.body.append(layer);
    try {
      fakeFrames();
      render(<Probe />, { wrapper: WithQuery });
      await frames(3);
      expect(show).not.toHaveBeenCalled();
    } finally {
      layer.remove();
    }
  });

  it('keeps her shown under menus, dialogs, the modal root and toasts when the page has a preview layer', async () => {
    const layer = document.createElement('div');
    layer.dataset.previewLayer = '';
    layer.getBoundingClientRect = () => ({ x: 0, y: 64, width: 1000, height: 700, top: 64, left: 0, right: 1000, bottom: 764, toJSON: () => ({}) }) as DOMRect;
    document.body.append(layer);
    fakeFrames();
    render(<Probe />, { wrapper: WithQuery });
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    const over = { x: 40, y: 120, width: 300, height: 200, top: 120, left: 40, right: 340, bottom: 320, toJSON: () => ({}) } as DOMRect;
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.getBoundingClientRect = () => over;
    const toast = document.createElement('div');
    toast.dataset.stub = 'Toast';
    toast.getBoundingClientRect = () => over;
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const sheet = document.createElement('div');
    try {
      act(() => {
        document.body.append(menu, toast, dialog);
        document.getElementById(MODAL_ROOT_ID)?.append(sheet);
      });
      await frames(18);
      expect(hide).not.toHaveBeenCalled();
    } finally {
      act(() => [menu, toast, dialog, sheet, layer].forEach((el) => el.remove()));
    }
  });

  it('hides while a dialog sits in the modal root and shows again once it closes', async () => {
    const { getByTestId } = render(<Probe />, { wrapper: WithQuery });
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const dialog = document.createElement('div');
    act(() => document.getElementById(MODAL_ROOT_ID)?.append(dialog));
    await waitFor(() => expect(hide).toHaveBeenCalledTimes(1));
    expect(getByTestId('stage').dataset.live).toBeUndefined();
    act(() => dialog.remove());
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
  });

  it('hides as soon as the document is hidden, with no animation frame to run, and shows again once it is visible', async () => {
    fakeFrames();
    render(<Probe />, { wrapper: WithQuery });
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(hide).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it('hides on unmount', async () => {
    const { unmount } = render(<Probe />, { wrapper: WithQuery });
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    unmount();
    expect(hide).toHaveBeenCalledTimes(1);
  });

  it('hides when the shell cannot draw it and does not ask again for the same action', async () => {
    show.mockRejectedValue(Object.assign(new Error('failed'), { code: 'failed' }));
    fakeFrames();
    const { getByTestId } = render(<Probe />, { wrapper: WithQuery });
    await frames(3);
    expect(hide).toHaveBeenCalledTimes(1);
    act(() => window.dispatchEvent(new Event('resize')));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    expect(getByTestId('stage').dataset.live).toBeUndefined();
  });

  it('shows again once a mod switch is accepted, so the stage draws her new look', async () => {
    const set = vi.fn(async ({ values }: { values: Record<string, number> }) => ({ values, adjusted: [] }));
    const bridge = window.agenticComplex!;
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, modSettings: { ...bridge.avatar.modSettings, set } } };
    const settings: ModSettingRow[] = [{ id: 'coat', name: '外套', category: 'clothing', default: 1, values: [{ value: 0, name: '隐藏' }, { value: 1, name: '显示' }] }];
    const { findByRole } = render(<><Probe /><ModSettings character="si" appearance={{ id: 'summer', name: '夏装' }} settings={settings} ro={null} toast={() => {}} /></>, { wrapper: WithQuery });
    await waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const coat = await findByRole('switch', { name: '外套' });
    expect(coat.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(coat);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show).toHaveBeenLastCalledWith({ x: 40, y: 120, w: 600, h: 360 });
  });

  it('shows again when a render setting is saved, and a failed reload offers the retry with the same settings', async () => {
    const qc = createQueryClient();
    // `saved` is keyed by row id (app/electron/src/common/settings.ts snapshot()).
    qc.setQueryData(['character', 'settings'], { rows: {}, saved: { 'rnd.outline': 'original', 'beh.stay': false }, statuses: {} });
    fakeFrames();
    const { getByRole, getByTestId } = render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>);
    await frames(3);
    expect(getByTestId('stage').dataset.live).toBe('true');
    // A setting that is not a render one shows nothing again.
    act(() => qc.setQueryData(['character', 'settings'], { rows: {}, saved: { 'rnd.outline': 'original', 'beh.stay': true }, statuses: {} }));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    show.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 'failed' }));
    act(() => qc.setQueryData(['character', 'settings'], { rows: {}, saved: { 'rnd.outline': 'subtle', 'beh.stay': true }, statuses: {} }));
    await frames(3);
    expect(getByRole('button', { name: '重试预览' })).toBeTruthy();
    expect(show).toHaveBeenCalledTimes(2);
    expect(getByTestId('stage').dataset.live).toBeUndefined();
    fireEvent.click(getByRole('button', { name: '重试预览' }));
    await frames(3);
    expect(getByTestId('stage').dataset.live).toBe('true');
    expect(show).toHaveBeenCalledTimes(3);
  });
});
