import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PickedHandle } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock';
import { Composer, dropDraft, type ComposerProps, type SendOptions, type SendResult } from '../../src/pages/chat/Composer';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

const composer = (over: Partial<ComposerProps> = {}) => (
  <Composer topicId="voice" canAttach history={false} busy={false} kernel={null} failed={null} sending={false} onSend={async () => 'sent'} onResend={() => {}} onDiscardFailed={() => {}} onRecheck={() => {}} onStop={null} {...over} />
);
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '消息' });
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const send = (init = {}) => fireEvent.keyDown(box(), { key: 'Enter', ...init });
const pickFrom = (picks: Array<Promise<PickedHandle>>, routes: MockRoute[] = []) => {
  const base = createFakeBridge({ surface: 'main', still: true, routes });
  const release = vi.fn(async () => {});
  window.agenticComplex = { ...base, files: { ...base.files, pickFile: () => picks.shift()!, release } };
  return release;
};
const attach = () => {
  fireEvent.click(screen.getByRole('button', { name: '附加' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '添加文件或图片' }));
};
const look = () => {
  fireEvent.click(screen.getByRole('button', { name: '附加' }));
  return screen.getByRole('menuitemcheckbox', { name: /^附带当前屏幕识读/ });
};
const FILE = { handle: 'h-1', displayName: '销量.csv' };
/** An `onSend` answered by hand. */
const held = () => {
  let finish = (_: SendResult) => {};
  return { onSend: vi.fn(() => new Promise<SendResult>((r) => (finish = r))), finish: (r: SendResult) => act(async () => finish(r)) };
};

describe('the draft', () => {
  it('keeps text, files and the look flag when a send is called off, and the next send carries them', async () => {
    pickFrom([Promise.resolve(FILE)]);
    const answers: SendResult[] = ['kept', 'sent'];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(composer({ onSend, topicId: 'keep' }));
    attach();
    await screen.findByText(FILE.displayName);
    fireEvent.click(look());
    type('汇总一下');
    send();
    await act(async () => {});
    expect(box().value).toBe('汇总一下');
    send();
    await waitFor(() => expect(box().value).toBe(''));
    expect(onSend.mock.calls).toEqual(Array(2).fill(['汇总一下', { look: true, files: [FILE] }]));
    expect(screen.queryByText(FILE.displayName)).toBeNull();
  });

  it('is sent once, by Enter alone, and only its own topic is cleared', async () => {
    const { onSend, finish } = held();
    const { rerender } = render(composer({ onSend, topicId: 'a' }));
    type('给 A');
    send({ shiftKey: true });
    send({ isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    send();
    send();
    expect(onSend).toHaveBeenCalledTimes(1);
    rerender(composer({ onSend, topicId: 'b' }));
    type('给 B');
    await finish('sent');
    expect(box().value).toBe('给 B');
    rerender(composer({ onSend, topicId: 'a' }));
    expect(box().value).toBe('');
  });

  it('a late send clears only its own draft after the input reopens, even if the same words were typed again', async () => {
    pickFrom([Promise.resolve(FILE)]);
    const { onSend, finish } = held();
    const open = () => render(composer({ onSend, topicId: 'returned' }));
    const first = open();
    type('再试一次');
    send();
    first.unmount();
    const next = open();
    type('');
    type('再试一次');
    attach();
    await screen.findByText(FILE.displayName);
    await finish('sent');
    next.unmount();
    const back = open();
    expect(box().value).toBe('再试一次');
    expect(screen.getByText(FILE.displayName)).toBeTruthy();
    send();
    back.unmount();
    open();
    await finish('sent');
    expect(box().value).toBe('');
    expect(screen.queryByText(FILE.displayName)).toBeNull();
  });

  it('too long for agentd stays in the input, with why', () => {
    const { onSend } = held();
    render(composer({ onSend, topicId: 'long' }));
    type('长'.repeat(8001));
    send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText(/8000/)).toBeTruthy();
    type('长'.repeat(8000));
    send();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('goes with its topic, including files still being picked or sent', async () => {
    let picked = (_: PickedHandle) => {};
    const revoked: string[] = [];
    const release = pickFrom([Promise.resolve(FILE), new Promise((r) => (picked = r))],
      [{ method: 'POST', path: '/agent/scopes/:id/revoke', handler: ({ params }) => (revoked.push(params.id!), { status: 200, body: {} }) }]);
    const { onSend, finish } = held();
    const { rerender } = render(composer({ topicId: 'gone', onSend }));
    attach();
    await screen.findByText(FILE.displayName);
    attach();
    type('正在发送');
    send();
    rerender(composer({ topicId: 'other' }));
    dropDraft('gone');
    await act(async () => picked({ handle: 'late', displayName: 'late.csv' }));
    await finish({ message: 'kept', scope_id: 'old' });
    expect(release).toHaveBeenCalledWith(FILE.handle);
    expect(release).toHaveBeenCalledWith('late');
    await waitFor(() => expect(revoked).toEqual(['old']));
    expect(box().value).toBe('');
    rerender(composer({ topicId: 'gone' }));
    expect(box().value).toBe('');
    expect(screen.queryByText(FILE.displayName)).toBeNull();
    expect(screen.queryByText('late.csv')).toBeNull();
  });
});

describe('what may leave with a line', () => {
  it('a file picked in one topic stays in that topic', async () => {
    let done = (_: PickedHandle) => {};
    pickFrom([new Promise((r) => (done = r))]);
    const { rerender } = render(composer({ topicId: 'pick-a' }));
    attach();
    rerender(composer({ topicId: 'pick-b' }));
    await act(async () => done(FILE));
    expect(screen.queryByText(FILE.displayName)).toBeNull();
    rerender(composer({ topicId: 'pick-a' }));
    expect(screen.getByText(FILE.displayName)).toBeTruthy();
  });

  it('files already made into a scope are taken back by 移除: the scope is revoked and the next line goes without it', async () => {
    const revoked: string[] = [];
    pickFrom([Promise.resolve(FILE)], [{ method: 'POST', path: '/agent/scopes/:id/revoke', handler: ({ params }) => (revoked.push(params.id!), { status: 200, body: {} }) }]);
    const answers: SendResult[] = [{ message: 'kept', scope_id: 's1' }, 'sent'];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(composer({ onSend, topicId: 'scope' }));
    attach();
    await screen.findByText(FILE.displayName);
    type('汇总一下');
    send();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: `移除 ${FILE.displayName}` }));
    await waitFor(() => expect(revoked).toEqual(['s1']));
    send();
    expect(onSend.mock.lastCall![1]).toEqual({ look: false });
  });

  it('no file goes to an engine that opens none, and no screen reading with sharing off', async () => {
    pickFrom([Promise.resolve(FILE)]);
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => 'sent' as const);
    const { rerender } = render(composer({ onSend, topicId: 'off', lookOff: '没开截图' }));
    attach();
    await screen.findByText(FILE.displayName);
    rerender(composer({ onSend, topicId: 'off', lookOff: '没开截图', canAttach: false }));
    fireEvent.click(look());
    type('看看这个');
    send();
    expect(onSend).toHaveBeenCalledWith('看看这个', { look: false });
    expect(await screen.findByText(/无法附带文件/)).toBeTruthy();
  });
});

describe('语音输入', () => {
  function shell() {
    const base = createFakeBridge({ surface: 'main', still: true });
    const dictate = vi.fn(base.desktop.dictate);
    window.agenticComplex = { ...base, files: { ...base.files, pickFile: async () => FILE },
      desktop: { ...base.desktop, dictate, onState: (cb) => base.desktop.onState((s) => cb({ ...s, pips: { ...s.pips, voice: 'on' } })) } };
    return dictate;
  }
  const mic = () => document.querySelector<HTMLButtonElement>('[data-mic] button')!;
  const ready = () => waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
  const down = () => fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
  const up = () => fireEvent.pointerUp(mic(), { button: 0, pointerId: 1 });

  it.each<[string, () => void, (unmount: () => void) => void, string]>([
    ['the pointer', down, () => {
      up();
      fireEvent.lostPointerCapture(mic(), { pointerId: 1 });
      fireEvent.click(mic(), { detail: 1 });
    }, 'up'],
    ['a pointer whose window loses the focus', down, () => {
      fireEvent.blur(window);
      up();
    }, 'end'],
    ['Space, let go after focus moved on', () => {
      fireEvent.keyDown(mic(), { key: ' ' });
      fireEvent.keyDown(mic(), { key: ' ', repeat: true });
    }, () => fireEvent.keyUp(box(), { key: ' ' }), 'up'],
    ['a press while the page goes', down, (unmount) => unmount(), 'end'],
  ])('tells the press and the end of it, once each: %s', async (_name, press, release, told) => {
    const dictate = shell();
    const { unmount } = render(composer());
    await ready();
    press();
    expect(dictate.mock.calls).toEqual([['down']]);
    release(unmount);
    expect(dictate.mock.calls).toEqual([['down'], [told]]);
  });

  it('takes a press again after Space ended the take that listened on', async () => {
    const dictate = shell();
    let heard = (_: string) => {};
    dictate.mockImplementation((phase) => (phase === 'down' ? new Promise((resolve) => (heard = resolve)) : Promise.resolve('')));
    render(composer({ topicId: 'space' }));
    await ready();
    const space = () => {
      fireEvent.keyDown(mic(), { key: ' ' });
      fireEvent.keyUp(mic(), { key: ' ' });
    };
    space();
    const words = heard;
    space();
    await act(async () => words('你好'));
    expect([box().value, mic().getAttribute('aria-pressed')]).toEqual(['你好', 'false']);
    space();
    expect(dictate.mock.calls.flat()).toEqual(['down', 'up', 'down', 'up', 'down', 'up']);
  });

  it('puts the words at the cursor; Enter waits for them and sends them with the text, the file, the quote and the look flag', async () => {
    shell();
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => 'sent' as const);
    render(composer({ onSend, topicId: 'said', quote: { text: '上次那张表', turn_id: 't1', part: 'reply' } }));
    await ready();
    attach();
    await screen.findByText(FILE.displayName);
    fireEvent.click(look());
    type('记一下：。别忘了');
    box().setSelectionRange(4, 4);
    down();
    up();
    send();
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {});
    expect([box().value, box().selectionStart, document.activeElement]).toEqual(['记一下：明天下午三点开会。别忘了', 12, box()]);
    send();
    expect(onSend).toHaveBeenCalledExactlyOnceWith('记一下：明天下午三点开会。别忘了', { look: true, files: [FILE], quote_turn: { turn_id: 't1', part: 'reply' } });
  });

  it('leaves devices alone while typing and explains failed dictation with the microphone connected at that moment', async () => {
    const dictate = shell();
    const enumerateDevices = vi.fn(async (): Promise<{ kind: string }[]> => []);
    const media = Object.assign(new EventTarget(), { enumerateDevices });
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: media }));
    render(<>{composer({ topicId: 'plug' })}<ToastHost /></>);
    await ready();
    type('保留草稿');
    expect(enumerateDevices).not.toHaveBeenCalled();
    const attempt = () => {
      dictate.mockRejectedValueOnce({ code: 'declined', detail: '没听清' });
      down();
      up();
    };
    attempt();
    await screen.findByText(/没有找到麦克风/);
    enumerateDevices.mockResolvedValue([{ kind: 'audioinput' }]);
    attempt();
    await screen.findByText('没听清');
    expect(box().value).toBe('保留草稿');
  });

  it('keeps the words in the topic they were said in, and keeps the text when none came', async () => {
    const dictate = shell();
    dictate.mockResolvedValueOnce('call me').mockRejectedValueOnce({ code: 'declined', detail: '没听清' });
    const { rerender } = render(composer({ topicId: 'said-a' }));
    await ready();
    type('Please');
    down();
    rerender(composer({ topicId: 'said-b' }));
    await act(async () => {});
    expect(box().value).toBe('');
    rerender(composer({ topicId: 'said-a' }));
    expect(box().value).toBe('Please call me');
    down();
    await act(async () => {});
    expect(box().value).toBe('Please call me');
    expect(mic().getAttribute('aria-pressed')).not.toBe('true');
  });
});
