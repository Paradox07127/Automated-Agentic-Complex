import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const SELECTION: Extract<DesktopCommand, { kind: 'selection' }> = { kind: 'selection', source: 'selection', text: '  The quick  brown fox\n第二行，带空格 ', app: '备忘录', truncated: false };
const QUOTE = { quote: { text: SELECTION.text, app: '备忘录' } };
const WINDOW: DesktopCommand = { kind: 'window', windowId: 77, pid: 123, app: '预览', bundleId: 'com.apple.Preview', title: 'a.pdf' };

/** 快速输入 opened as native opens it, with `attached` sent just before. */
async function openInput(attached: DesktopCommand) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const listeners = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (listeners.add(cb), () => listeners.delete(cb)));
  const say = vi.spyOn(bridge.desktop, 'say');
  window.location.hash = '#/bubble?still=1';
  render(<BubbleRoot />);
  const send = async (...cs: DesktopCommand[]) => {
    for (const c of cs) await flush(async () => listeners.forEach((cb) => cb(c)));
  };
  await send(attached, { kind: 'open', mode: 'input' });
  const dialog = await screen.findByRole('dialog', { name: '快速输入' });
  const press = (name: string) => flush(async () => fireEvent.click(within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('button', { name })));
  const line = async (value: string) => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
  };
  return { say, send, dialog, press, line };
}

describe('what 快速输入 opened with', () => {
  it('shows the exact text the hot key read and sends nothing; 翻译 sends exactly its preview, out of memory', async () => {
    const { say, dialog, press } = await openInput(SELECTION);
    expect(dialog.querySelector('[data-attachment-text]')?.textContent).toBe(SELECTION.text);
    await press('翻译');
    const preview = dialog.querySelector('[data-say-preview]')!.textContent!;
    expect(preview.endsWith(`\n\n${SELECTION.text}`)).toBe(true);
    expect(say).not.toHaveBeenCalled();
    await press('发送');
    expect(say).toHaveBeenCalledExactlyOnceWith({ text: preview, attachWindow: false, noMemory: true, surface: 'quick_input' });
  });

  it.each([
    ['a selection', SELECTION, QUOTE, '不附带此段文字'],
    ['a drop scope', { kind: 'scope', scopeId: 's1', files: 2 } as const, { scopeId: 's1' }, '移除附件'],
    ['a window', WINDOW, { lookWindow: { windowId: 77, pid: 123 } }, '不附带此窗口'],
  ])('%s goes with the typed line, and not once ✕ took it off', async (_, attached, sent, drop) => {
    for (const kept of [true, false]) {
      const { say, press, line } = await openInput(attached);
      if (!kept) await press(drop);
      await line('这是什么');
      expect(say).toHaveBeenCalledExactlyOnceWith({ text: '这是什么', attachWindow: false, surface: 'quick_input', ...(kept && sent) });
      cleanup();
    }
  });

  it('an attachment goes with the open it came for, not with the next one', async () => {
    const { say, send, line } = await openInput(WINDOW);
    await send({ kind: 'close' }, { kind: 'open', mode: 'input' });
    await line('你好');
    expect(say).toHaveBeenCalledExactlyOnceWith({ text: '你好', attachWindow: false, surface: 'quick_input' });
  });

  it('a refused read shows its message and no attachment', async () => {
    const { dialog } = await openInput({ kind: 'selectionRefused', message: '安全输入中，没有读取' });
    within(dialog).getByText('安全输入中，没有读取');
    expect(dialog.querySelector('[data-attachment-text]')).toBeNull();
  });
});
