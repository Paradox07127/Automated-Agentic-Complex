import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, SayRequest, SayResult } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { dropSayOf } from '../../src/surfaces/desktop/bubble/drop';
import type { DesktopPresence } from '../../src/surfaces/desktop/tags/presence';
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

/** 快速输入 opened as native opens it, with `attached` sent just before; the program `pilot` drives her and `answering` is who gets the line. */
async function openInput(attached: DesktopCommand, pilot: string | null = null, answering = pilot) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const listeners = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (listeners.add(cb), () => listeners.delete(cb)));
  const watchers = new Set<(p: DesktopPresence) => void>();
  const presence = { pilot, answering, answering_id: answering && `program ${answering}` } as DesktopPresence;
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (watchers.add(cb), cb(presence), () => watchers.delete(cb)));
  const drives = (name: string | null, id = name && `program ${name}`) =>
    flush(async () => watchers.forEach((cb) => cb({ ...presence, pilot: name, answering: name, answering_id: id })));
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
  return { bridge, say, send, dialog, press, line, drives };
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
    expect(say).toHaveBeenCalledExactlyOnceWith({ answering: '', ...sent, surface: 'quick_input' });
  });

  it('提醒 sends once a time is picked', async () => {
    const { say, press } = await openInput(SELECTION);
    await press('提醒');
    expect(say).not.toHaveBeenCalled();
    await press('1 小时');
    expect(say).toHaveBeenCalledExactlyOnceWith({ answering: '', text: `提醒我1小时后 ${SELECTION.text}`, surface: 'quick_input' });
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
      expect(say).toHaveBeenCalledExactlyOnceWith({ answering: '', text: '这是什么', attachWindow: false, surface: 'quick_input', ...(kept && sent) });
      cleanup();
    }
  });

  it('an attachment goes with the open it came for, not with the next one', async () => {
    const { say, send, line } = await openInput(WINDOW);
    await send({ kind: 'close' }, { kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await line('你好');
    expect(say).toHaveBeenCalledExactlyOnceWith({ answering: '', text: '你好', attachWindow: false, surface: 'quick_input' });
  });

  it('a refused read shows its message and no attachment', async () => {
    const { dialog } = await openInput({ kind: 'selectionRefused', message: '安全输入中，没有读取' });
    within(dialog).getByText('安全输入中，没有读取');
    expect(dialog.querySelector('[data-attachment-text]')).toBeNull();
  });
});

describe('while a program answers in her place', () => {
  const REFUSED = /^发送失败：现在由外部程序回答/;
  const PILOTED: SayResult = { ok: false, reason: 'rejected', status: 409, code: 'piloted' };
  const enter = () => flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
  /** Who each line sent was written for. */
  const meant = (say: { mock: { calls: [SayRequest][] } }) => say.mock.calls.map(([r]) => r.answering);

  it('the box names who gets the words', async () => {
    const { dialog, drives } = await openInput({ kind: 'close' }, 'AstrBot');
    within(dialog).getByText(/由 AstrBot 驱动/);
    within(dialog).getByRole('textbox', { name: /AstrBot/ });
    await drives(null);
    expect(within(dialog).queryByText(/AstrBot/)).toBeNull();
  });

  it('the words of 记住 and 提醒, which hold the selection, are for her alone', async () => {
    const { say, dialog, press } = await openInput(SELECTION, 'AstrBot');
    say.mockResolvedValue(PILOTED);
    await press('记住');
    within(dialog).getByText(REFUSED);
    await press('提醒');
    await press('1 小时');
    within(dialog).getByText(REFUSED);
    expect(meant(say)).toEqual(['', '']);
  });

  it('so are a drop\'s text and file paths', async () => {
    const { say, dialog, line } = await openInput({ kind: 'scope', scopeId: null, files: 0, items: [{ kind: 'text', text: '工资条' }] } as never, 'AstrBot');
    say.mockResolvedValue(PILOTED);
    await line('看看');
    within(dialog).getByText(REFUSED);
    expect(meant(say)).toEqual(['']);
    expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe('看看');
  });

  it.each([['with its attachment', false], ['after its attachment is gone', true]])('a line that failed for want of her model is still for her when sent again (%s)', async (_, dropped) => {
    const { bridge, say, dialog, press, line, drives } = await openInput(SELECTION, null);
    vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { routes: { chat: { ready: false, error: 'no_key' } } } } as never);
    say.mockResolvedValue({ ok: false, reason: 'kernel', code: 'no_llm' });
    await line('工资多少');
    if (dropped) await press('不附带此段文字');
    await drives('AstrBot');
    say.mockResolvedValue(PILOTED);
    await press('重试发送');
    within(dialog).getByText(REFUSED);
    expect(meant(say)).toEqual(['', '']);
  });

  it('a program that drives her and answers in another topic stops nothing', async () => {
    const { say, dialog, press } = await openInput(SELECTION, 'AstrBot', null);
    expect(within(dialog).queryByText(/AstrBot/)).toBeNull();
    await press('记住');
    expect(say).toHaveBeenCalledExactlyOnceWith({ answering: '', text: `记住 ${SELECTION.text}`, surface: 'quick_input' });
  });

  it('typed words still go', async () => {
    const { say, line } = await openInput({ kind: 'close' }, 'AstrBot');
    await line('你好');
    expect(say).toHaveBeenCalledExactlyOnceWith({ answering: 'program AstrBot', text: '你好', attachWindow: false, surface: 'quick_input' });
  });

  it.each(['⏎', '发送消息'])('a line that failed goes by %s to whom it was written for, and an edited one or the next to who answers now', async (way) => {
    const { say, line, drives, press, send } = await openInput(WINDOW, 'AstrBot');
    say.mockResolvedValue({ ok: false, reason: 'rejected', detail: '坏了' });
    const again = () => (way === '⏎' ? enter() : press(way));
    await line('你好');
    await drives('另一个');
    await again();
    await again();
    await line('你好呀');
    await send({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
    await drives('第三个');
    await line('又一句');
    expect(meant(say)).toEqual(['program AstrBot', 'program AstrBot', 'program AstrBot', 'program 另一个', 'program 第三个']);
  });

  it('a line refused with a drop goes to the program the box named once the drop is off', async () => {
    const { say, line, press } = await openInput({ kind: 'scope', scopeId: 's1', files: 2 }, 'AstrBot');
    say.mockResolvedValue(PILOTED);
    await line('看看');
    await press('移除附件');
    await enter();
    expect(meant(say)).toEqual(['', 'program AstrBot']);
  });

  it('a line refused for a program that is not connected goes to it once it is', async () => {
    const { say, line, drives } = await openInput({ kind: 'close' });
    say.mockResolvedValue({ ok: false, reason: 'rejected', status: 409, code: 'pilot_away' });
    await line('你好');
    await drives('AstrBot');
    await enter();
    expect(meant(say)).toEqual(['', 'program AstrBot']);
  });

  it('a line that failed goes to no other service of the same name when sent again', async () => {
    const { say, press, line, drives } = await openInput({ kind: 'close' });
    await drives('小助手', 'bot 1 chat https://old.example');
    say.mockResolvedValue({ ok: false, reason: 'kernel' });
    await line('工资多少');
    await drives('小助手', 'bot 1 chat https://new.example');
    await press('重试发送');
    expect(meant(say)).toEqual(['bot 1 chat https://old.example', 'bot 1 chat https://old.example']);
  });
});
