import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, SayResult } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { dropSayOf } from '../../src/surfaces/desktop/bubble/drop';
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
  await send(attached, { kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
  const dialog = await screen.findByRole('dialog', { name: '快速输入' });
  const press = (name: string) => flush(async () => fireEvent.click(within(screen.getByRole('dialog', { name: '快速输入' })).getByRole('button', { name })));
  const line = async (value: string) => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
  };
  return { say, send, dialog, press, line };
}

it('a text dropped on her goes out as a quote the user handed over', () => {
  const said = dropSayOf('translate', 'text', [{ kind: 'text', text: '会议改到周四' }], null);
  expect(said.quote).toEqual({ text: '会议改到周四', app: null, dropped: true });
  expect(said.text).not.toContain('会议改到周四');
});

describe('what 快速输入 opened with', () => {
  it.each([
    ['解释', { text: '解释这段文字', ...QUOTE }],
    ['翻译', { text: '翻译这段文字：中文译为英文，其他语言译为中文', ...QUOTE }],
    ['改错', { text: '修正这段文字中的错别字与语病，仅返回修改后的文字', ...QUOTE }],
    ['记住', { text: `记住 ${SELECTION.text}` }],
  ])('shows the exact text the hot key read; one press on %s sends it', async (action, sent) => {
    const { say, dialog, press } = await openInput(SELECTION);
    expect(dialog.querySelector('[data-attachment-text]')?.textContent).toBe(SELECTION.text);
    expect(say).not.toHaveBeenCalled();
    await press(action);
    expect(say).toHaveBeenCalledExactlyOnceWith({ ...sent, surface: 'quick_input' });
  });

  it('提醒 sends once a time is picked', async () => {
    const { say, press } = await openInput(SELECTION);
    await press('提醒');
    expect(say).not.toHaveBeenCalled();
    await press('1 小时');
    expect(say).toHaveBeenCalledExactlyOnceWith({ text: `提醒我1小时后 ${SELECTION.text}`, surface: 'quick_input' });
  });

  it('an action on its way takes no second press, and one that failed keeps the selection', async () => {
    const { say, dialog, press } = await openInput(SELECTION);
    let answer = (_: SayResult) => {};
    say.mockImplementation(() => new Promise((r) => (answer = r)));
    await press('翻译');
    await press('记住');
    expect(say).toHaveBeenCalledTimes(1);
    await flush(async () => answer({ ok: false, reason: 'agentd' }));
    within(dialog).getByRole('status');
    expect(dialog.querySelector('[data-attachment-text]')?.textContent).toBe(SELECTION.text);
  });

  it.each([
    ['a selection', SELECTION, QUOTE, '不附带此段文字'],
    ['a drop scope', { kind: 'scope', scopeId: 's1', files: 2 } as const, { scope_id: 's1' }, '移除附件'],
    ['a window', WINDOW, { look_window: { window_id: 77, pid: 123 } }, '不附带此窗口'],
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
    await send({ kind: 'close' }, { kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await line('你好');
    expect(say).toHaveBeenCalledExactlyOnceWith({ text: '你好', attachWindow: false, surface: 'quick_input' });
  });

  it('a refused read shows its message and no attachment', async () => {
    const { dialog } = await openInput({ kind: 'selectionRefused', message: '安全输入中，没有读取' });
    within(dialog).getByText('安全输入中，没有读取');
    expect(dialog.querySelector('[data-attachment-text]')).toBeNull();
  });
});
