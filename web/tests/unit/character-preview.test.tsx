// Live preview of the character page: the stage's rect goes to avatar.preview.show; blocks and unmounting hide it.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import words from '../../../protocol/i18n/zh-Hans/errors.json';
import { PREVIEW_LAYER } from '../../../protocol/ui-bridge/shell.mts';
import type { PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { ModSettings } from '../../src/pages/character/ModSettings';
import type { ModSettingRow } from '../../src/pages/character/modSettingsTable';
import { Stage, type StageProps } from '../../src/pages/character/Stage';
import { useLivePreview } from '../../src/features/character/usePreview';
import type { OperatorProps } from '../../src/pages/character/Operator';
import { MOTIONS } from '../../src/mock/character';
import { MODAL_ROOT_ID } from '../../src/ui';
import { OperatorPage, SI } from './operatorPage';
import { WithQuery } from './withQuery';

function Probe() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const preview = useLivePreview(el, { character: 'si', action: undefined, blocked: false });
  return <><div ref={setEl} data-testid="stage" data-preview-layer="" data-live={preview.phase === 'live' || undefined} />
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
    return this.dataset.testid === 'stage' || 'previewStage' in this.dataset || 'previewLayer' in this.dataset ? RECT : ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect);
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
  it('shows over a layer that fills the window at 175 %, whose fractional edge passes innerWidth, and stays shown under a dialog', async () => {
    const layer = document.createElement('div');
    layer.dataset.previewLayer = '';
    const right = window.innerWidth + 0.5, bottom = window.innerHeight + 0.5;
    layer.getBoundingClientRect = () => ({ x: 0, y: 0, width: right, height: bottom, top: 0, left: 0, right, bottom, toJSON: () => ({}) }) as DOMRect;
    document.body.append(layer);
    try {
      fakeFrames();
      render(<Probe />, { wrapper: WithQuery });
      await frames(3);
      expect(show).toHaveBeenCalledWith({ x: 0, y: 0, w: Math.round(right), h: Math.round(bottom) });
      act(() => document.getElementById(MODAL_ROOT_ID)?.append(document.createElement('div')));
      await frames(3);
      expect(hide).not.toHaveBeenCalled();
    } finally {
      layer.remove();
    }
  });

  it('shows over its own page, not over the one that plays its exit beside it', async () => {
    const leaving = document.createElement('div');
    leaving.dataset.pageExit = 'character';
    const old = leaving.appendChild(document.createElement('div'));
    old.dataset.previewLayer = '';
    old.getBoundingClientRect = () => ({ ...RECT, x: 0, left: 0 });
    document.body.append(leaving);
    try {
      fakeFrames();
      render(<Probe />, { wrapper: WithQuery });
      await frames(3);
      expect(show).toHaveBeenCalledWith({ x: 40, y: 120, w: 600, h: 360 });
      expect(document.querySelector(PREVIEW_LAYER)).toBe(screen.getByTestId('stage'));
    } finally {
      leaving.remove();
    }
  });

  it('starts another selection without the progress and the failure of the one before it', async () => {
    let tell: (p: { fraction: number } | null) => void = () => {};
    const { avatar } = window.agenticComplex!;
    vi.spyOn(avatar.preview, 'onProgress').mockImplementation((l) => (tell = l as typeof tell, () => {}));
    let end: { no(e: unknown): void } | null = null;
    show.mockImplementation(() => new Promise((_done, no) => { end = { no }; }));
    let seen: ReturnType<typeof useLivePreview> | null = null;
    function Pick({ action, blocked }: { action: string; blocked: boolean }) {
      const [el, setEl] = useState<HTMLDivElement | null>(null);
      seen = useLivePreview(el, { character: 'si', action, blocked });
      return <div ref={setEl} data-testid="stage" data-preview-layer="" />;
    }
    fakeFrames();
    const { rerender } = render(<Pick action="a" blocked={false} />, { wrapper: WithQuery });
    await frames(2);
    act(() => tell({ fraction: 0.7 }));
    expect(seen!.progress).toBe(0.7);
    rerender(<Pick action="b" blocked={false} />);
    await frames(2);
    expect(seen!.progress).toBe(0);
    await act(async () => end!.no(new Error('failed')));
    expect(seen!.phase).toBe('failed');
    rerender(<Pick action="c" blocked />);
    await frames(2);
    expect(seen!.phase).toBe('idle');
  });

  it('asks for no size that rounds to nothing, and again on a screen of another scale', async () => {
    let height = 0.3;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(() => ({ ...RECT, height, bottom: RECT.top + height }));
    fakeFrames();
    render(<Probe />, { wrapper: WithQuery });
    await frames(3);
    expect(show).not.toHaveBeenCalled();
    height = RECT.height;
    act(() => void window.dispatchEvent(new Event('resize')));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    vi.stubGlobal('devicePixelRatio', window.devicePixelRatio + 1);
    act(() => void window.dispatchEvent(new Event('resize')));
    await frames(3);
    vi.unstubAllGlobals();
    expect(show).toHaveBeenCalledTimes(2);
  });

  it('hides at once with the document, shows again with it, and hides on unmount', async () => {
    fakeFrames();
    const { unmount } = render(<Probe />, { wrapper: WithQuery });
    await frames(3);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(hide).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
    unmount();
    expect(hide).toHaveBeenCalledTimes(2);
  });

  it('stops asking for a motion once it is deleted, and does not take it up again when the character comes back', async () => {
    const page = (over: Partial<OperatorProps> = {}) => <><OperatorPage pane="motion" {...over} /><div data-preview-layer="" /></>;
    const { rerender } = render(page(), { wrapper: WithQuery });
    const pick = () => act(async () => void fireEvent.click(document.querySelector('[data-motion="nod"] button')!));
    const asks = (action: string | undefined) => waitFor(() => expect(show.mock.calls.at(-1)?.map((at) => at.action)).toEqual([action]));
    await pick();
    await asks('nod');
    rerender(page({ actions: MOTIONS.filter((a) => a.id !== 'nod') }));
    await asks(undefined);
    rerender(page());
    await pick();
    await asks('nod');
    const other = { ...SI, id: 'other', active: false };
    rerender(page({ roster: [SI, other], current: 'other' }));
    await asks(undefined);
    const before = show.mock.calls.length;
    rerender(page());
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(before));
    await asks(undefined);
  });

  it('shows again once a mod switch is accepted, so the stage draws her new look', async () => {
    const set = vi.fn(async ({ values }: { values: Record<string, number> }) => ({ values, adjusted: [] }));
    const bridge = window.agenticComplex!;
    window.agenticComplex = { ...bridge, avatar: { ...bridge.avatar, modSettings: { ...bridge.avatar.modSettings, set } } };
    const settings: ModSettingRow[] = [{ id: 'coat', name: '外套', category: 'clothing', default: 1, values: [{ value: 0, hidden: true }, { value: 1 }] }];
    const { findByRole } = render(<><Probe /><ModSettings character="si" appearance="summer" settings={settings} garments={false} ro={null} toast={() => {}} /></>, { wrapper: WithQuery });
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
    qc.setQueryData(['settings', 'saved'], { saved: { 'rnd.outline': 'original', 'beh.stay': false }, statuses: {} });
    fakeFrames();
    const { getByRole, getByTestId } = render(<QueryClientProvider client={qc}><Probe /></QueryClientProvider>);
    await frames(3);
    expect(getByTestId('stage').dataset.live).toBe('true');
    // A setting that is not a render one shows nothing again.
    act(() => qc.setQueryData(['settings', 'saved'], { saved: { 'rnd.outline': 'original', 'beh.stay': true }, statuses: {} }));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    show.mockRejectedValueOnce(Object.assign(new Error('failed'), { code: 'failed' }));
    act(() => qc.setQueryData(['settings', 'saved'], { saved: { 'rnd.outline': 'subtle', 'beh.stay': true }, statuses: {} }));
    await frames(3);
    expect(getByRole('button', { name: '重试预览' })).toBeTruthy();
    expect(show).toHaveBeenCalledTimes(2);
    expect(getByTestId('stage').dataset.live).toBeUndefined();
    act(() => window.dispatchEvent(new Event('resize')));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
    fireEvent.click(getByRole('button', { name: '重试预览' }));
    await frames(3);
    expect(getByTestId('stage').dataset.live).toBe('true');
    expect(show).toHaveBeenCalledTimes(3);
  });
});

describe('the stage', () => {
  const noop = () => {};
  const mount = (mode: 'overview' | 'detail', characterId = 'si') =>
    render(
      <>
        <div data-preview-layer="" />
        <Stage mode={mode} name="示例乙" activity={null} offline={false} backoff={null} onRestart={noop} sw={{ phase: 'idle' }} currentName="示例乙" onRetry={noop} onDismiss={noop} characterId={characterId} />
      </>,
      { wrapper: WithQuery },
    );

  it('asks for the preview again once her renderer says hello, and drops the not-connected notice', async () => {
    const bridge = window.agenticComplex!;
    const first = await bridge.app.runtime();
    const at = (shown: string | null): RuntimeSnapshot => ({ ...first, character: { ...first.character, shown } });
    let push: (s: RuntimeSnapshot) => void = noop;
    window.agenticComplex = { ...bridge, app: { ...bridge.app, runtime: async () => at(null), onRuntime: (cb) => ((push = cb), noop) } };
    show.mockRejectedValueOnce(Object.assign(new Error('no character on the avatar yet'), { code: 'not_connected' }));
    const { container } = mount('overview');
    await waitFor(() => expect(container.querySelector('[data-stub="ErrorNotice"]')).not.toBeNull());
    expect(show).toHaveBeenCalledTimes(1);
    act(() => push(at('si')));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelector('[data-stub="ErrorNotice"]')).toBeNull());
  });

  /** A runtime the case pushes: agentd's process state and whether the shell is connected to it. */
  const withAgentd = async () => {
    const bridge = window.agenticComplex!;
    const first = await bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    let last = first;
    window.agenticComplex = { ...bridge, app: { ...bridge.app, onRuntime: (cb) => (heard.add(cb), cb(last), () => heard.delete(cb)) } };
    return (state: RuntimeSnapshot['processes']['agentd']['state'], agentd_connection: RuntimeSnapshot['agentd_connection']) => {
      last = { ...first, agentd_connection, processes: { ...first.processes, agentd: { ...first.processes.agentd, state } } };
      act(() => heard.forEach((cb) => cb(last)));
    };
  };
  const unreachable = () => Object.assign(new Error('agentd is unreachable'), { code: 'offline' });

  it('does not ask on its own for a character not shown yet while agentd is down, asks on 重试预览, and shows her once agentd is back', async () => {
    const agentd = await withAgentd();
    agentd('backoff', 'offline');
    fakeFrames();
    const first = mount('detail', 'cedar');
    await frames(3);
    expect(show).not.toHaveBeenCalled();
    show.mockRejectedValueOnce(unreachable());
    fireEvent.click(screen.getByRole('button', { name: '重试预览' }));
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    agentd('running', 'connected');
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
    expect(first.container.querySelector('[data-live]')).not.toBeNull();
    // The shell has her motion library now and shows her without agentd.
    first.unmount();
    agentd('backoff', 'offline');
    const second = mount('detail', 'cedar');
    await frames(3);
    expect(show).toHaveBeenCalledTimes(3);
    expect(second.container.querySelector('[data-live]')).not.toBeNull();
  });

  it('asks again by itself once agentd answers, after a show it was away for', async () => {
    const agentd = await withAgentd();
    agentd('running', 'offline');
    show.mockRejectedValueOnce(unreachable());
    fakeFrames();
    const { container } = mount('detail', 'birch');
    await frames(3);
    expect(show).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '重试预览' })).toBeTruthy();
    agentd('running', 'connected');
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-live]')).not.toBeNull();
  });

  it('asks again when agentd came back before the answer that it was away', async () => {
    const agentd = await withAgentd();
    agentd('running', 'offline');
    let refuse = () => {};
    show.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(unreachable()); }));
    fakeFrames();
    const { container } = mount('detail', 'elm');
    await frames(3);
    agentd('running', 'connected');
    refuse();
    await frames(3);
    expect(show).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-live]')).not.toBeNull();
  });

  it('asks the shell for any character it showed before, agentd down or not', async () => {
    const agentd = await withAgentd();
    agentd('running', 'connected');
    fakeFrames();
    for (const id of ['oak', 'pine']) {
      const { unmount } = mount('detail', id);
      await frames(3);
      unmount();
    }
    agentd('backoff', 'offline');
    mount('detail', 'oak');
    await frames(3);
    expect(show).toHaveBeenCalledTimes(3);
  });

  it('says under it why the preview failed, whose 重试预览 shows again', async () => {
    show.mockRejectedValue({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' });
    mount('detail');
    const line = await screen.findByText(new RegExp(words.preview_first_frame_timeout.reason));
    expect(line.closest('[role="status"]')).not.toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '重试预览' })));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
  });

  const STAGE: StageProps = { mode: 'overview', name: '示例乙', activity: null, offline: false, backoff: null, onRestart: noop, sw: { phase: 'idle' }, currentName: '示例乙', onRetry: noop, onDismiss: noop, characterId: 'si' };
  it('leaves her camera alone while she cannot be drawn', () => {
    const { container, rerender } = render(<Stage {...STAGE} />, { wrapper: WithQuery });
    const grip = container.querySelector('[data-inspect]')!;
    fireEvent.wheel(grip, { deltaY: -100, clientX: 340, clientY: 300 });
    expect(grip.hasAttribute('inert')).toBe(false);
    expect(screen.getByRole('button', { name: '镜头回正' })).toBeTruthy();
    rerender(<Stage {...STAGE} offline />);
    expect(grip.hasAttribute('inert')).toBe(true);
    expect(screen.queryByRole('button', { name: '镜头回正' })).toBeNull();
  });

  it('offers the retry of a failed preview over a warning about the desktop', async () => {
    show.mockRejectedValue({ code: 'preview_first_frame_timeout', detail: 'no frame in 8000 ms' });
    render(<><div data-preview-layer="" /><Stage {...STAGE} mode="detail" status={{ text: '没有选中动作', tone: 'warn' }} /></>, { wrapper: WithQuery });
    await waitFor(() => expect(screen.getByRole('button', { name: '重试预览' })).toBeTruthy());
  });
});
