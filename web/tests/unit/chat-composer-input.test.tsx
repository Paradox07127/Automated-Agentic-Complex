import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());

afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
});

const props = (over: Partial<ComposerProps> = {}): ComposerProps => ({
  history: false,
  busy: false,
  kernel: null,
  failed: null,
  sending: false,
  onSend: async () => 'sent' as const,
  onResend: () => {},
  onDiscardFailed: () => {},
  onRecheck: () => {},
  ...over,
});

const box = () => screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

describe('chat composer keys', () => {
  it('Shift+Enter does not send', () => {
    const onSend = vi.fn(async () => 'sent' as const);
    render(<Composer {...props({ onSend })} />);
    type('第一行');
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Enter while the input method composes does not send', () => {
    const onSend = vi.fn(async () => 'sent' as const);
    render(<Composer {...props({ onSend })} />);
    type('zai');
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe('chat composer: pasted and dropped files', () => {
  function adopting() {
    const base = createFakeBridge({ surface: 'main', still: true });
    const adoptPasted = vi.fn(async (items: Array<{ type: string; data: ArrayBuffer }>) =>
      items.map((it, i) => ({ handle: `P${i}`, displayName: `pasted-${i}.png`, size: it.data.byteLength })));
    const adoptDropped = vi.fn(async (files: File[]) => files.map((f, i) => ({ handle: `D${i}`, displayName: f.name, size: f.size })));
    window.agenticComplex = { ...base, files: { ...base.files, adoptPasted, adoptDropped } };
    return { adoptPasted, adoptDropped };
  }

  it('removing a file from the tray gives its handle back to the shell', async () => {
    const { adoptPasted } = adopting();
    const release = vi.fn(async () => undefined);
    window.agenticComplex = { ...window.agenticComplex!, files: { ...window.agenticComplex!.files, adoptPasted, release } };
    render(<Composer {...props()} />);
    fireEvent.paste(box(), { clipboardData: { files: [new File([new Uint8Array([1])], 'image.png', { type: 'image/png' })], getData: () => '' } });
    await waitFor(() => expect(screen.getByText('pasted-0.png')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '移除 pasted-0.png' }));
    expect(screen.queryByText('pasted-0.png')).toBeNull();
    expect(release).toHaveBeenCalledWith('P0');
  });
});

describe('chat composer prewarm', () => {
  it('warms the quick session once typing pauses, not on each key', async () => {
    vi.useFakeTimers();
    try {
      let warmed = 0;
      const routes: MockRoute[] = [{ method: 'POST', path: '/chat/prewarm', handler: () => (warmed++, { status: 200, body: { ready: true } }) }];
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
      render(<Composer {...props()} />);
      type('早');
      await act(() => vi.advanceTimersByTimeAsync(300));
      type('早上好');
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(warmed).toBe(0);
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(warmed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a warm-up that failed is tried again at the next pause', async () => {
    vi.useFakeTimers();
    try {
      let warmed = 0;
      const routes: MockRoute[] = [{ method: 'POST', path: '/chat/prewarm', handler: () => (warmed++ === 0 ? { status: 503, body: { error: 'offline' } } : { status: 200, body: { ready: true } }) }];
      window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
      render(<Composer {...props()} />);
      type('早');
      await act(() => vi.advanceTimersByTimeAsync(700));
      type('早上好');
      await act(() => vi.advanceTimersByTimeAsync(700));
      expect(warmed).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
