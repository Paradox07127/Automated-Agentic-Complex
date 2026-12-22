import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PickedHandle } from '../../src/bridge';
import type { DroppedHandle } from '../../src/bridge/adopt';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock';
import { Composer, type ComposerProps, type SendOptions, type SendResult } from '../../src/pages/chat/Composer';
import { pluginsOn, pluginsReset } from './plugins';
import { setPlugins } from '../../src/shell/plugins';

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
/** Enter in the box: the composer has no send key. */
const send = () => fireEvent.keyDown(box(), { key: 'Enter' });
const pickFrom = (picks: Array<() => Promise<PickedHandle | null>>, routes: MockRoute[] = []) => {
  const base = createFakeBridge({ surface: 'main', still: true, routes });
  const pickFile = vi.fn(async () => picks.shift()!());
  window.agenticComplex = { ...base, files: { ...base.files, pickFile } };
  return pickFile;
};
const attach = () => {
  fireEvent.click(screen.getByRole('button', { name: '附加' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '添加文件或图片' }));
};
const flag = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: '附加' }));
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name }));
};

describe('composer keeps the draft until the line is taken', () => {
  it('a declined send leaves text, flags and files, and the next send still carries them', async () => {
    const scopes: unknown[] = [];
    pickFrom([async () => ({ handle: 'h-1', displayName: '销量.csv' })], [{ method: 'POST', path: '/agent/scopes', handler: ({ body }) => (scopes.push(body), { status: 201, body: {} }) }]);
    const answers: SendResult[] = ['kept', 'sent'];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(<Composer {...props({ onSend, topicId: 'keep-a' })} />);
    attach();
    await screen.findByText('销量.csv');
    flag('附带当前屏幕识读');
    type('汇总一下');
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(box().value).toBe('汇总一下');
    expect(screen.getByText('销量.csv')).toBeTruthy();
    expect(screen.getByRole('button', { name: '移除屏幕识读' })).toBeTruthy();
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
    expect(onSend.mock.calls[0]![1]).toEqual({ look: true, files: [{ handle: 'h-1', displayName: '销量.csv' }] });
    await waitFor(() => expect(box().value).toBe(''));
    // The composer hands the files over; the scope is made after the user agrees, not here.
    expect(scopes).toEqual([]);
  });

  it('a sent line clears only the draft it left, even after another topic was opened', async () => {
    let finish: (r: SendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<SendResult>((r) => (finish = r)));
    const { rerender } = render(<Composer {...props({ onSend, topicId: 'late-a' })} />);
    type('给 A');
    send();
    rerender(<Composer {...props({ onSend, topicId: 'late-b' })} />);
    type('给 B 的新草稿');
    await act(async () => finish('sent'));
    expect(box().value).toBe('给 B 的新草稿');
    rerender(<Composer {...props({ onSend, topicId: 'late-a' })} />);
    expect(box().value).toBe('');
  });

  it('a send in flight is not sent twice', async () => {
    let finish: (r: SendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<SendResult>((r) => (finish = r)));
    render(<Composer {...props({ onSend, topicId: 'twice' })} />);
    type('一次');
    send();
    send();
    expect(onSend).toHaveBeenCalledTimes(1);
    await act(async () => finish('sent'));
  });

  it('files made into the scope of a kept line stay in the tray as one item; removing it revokes the scope and the next line goes without it', async () => {
    const revoked: string[] = [];
    pickFrom(
      [async () => ({ handle: 'h-1', displayName: 'a.csv' }), async () => ({ handle: 'h-2', displayName: 'b.csv' })],
      [{ method: 'POST', path: '/agent/scopes/:id/revoke', handler: ({ params }) => (revoked.push(params.id!), { status: 200, body: { revoked: true } }) }],
    );
    const answers: SendResult[] = [{ message: 'kept', scope_id: 's1' }, 'sent'];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(<Composer {...props({ onSend, topicId: 'kept-scope' })} />);
    attach();
    await screen.findByText('a.csv');
    attach();
    await screen.findByText('b.csv');
    type('汇总一下');
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const remove = await screen.findByRole('button', { name: /^移除 a\.csv.*b\.csv$/ });
    fireEvent.click(remove);
    await waitFor(() => expect(revoked).toEqual(['s1']));
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![1]).toEqual({ look: false });
  });

  it('a kept scope kept a second time still shows the names of its files', async () => {
    pickFrom([async () => ({ handle: 'h-1', displayName: 'a.csv' }), async () => ({ handle: 'h-2', displayName: 'b.csv' })]);
    const answers: SendResult[] = [{ message: 'kept', scope_id: 's1' }, { message: 'kept', scope_id: 's1' }];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(<Composer {...props({ onSend, topicId: 'kept-twice' })} />);
    attach();
    await screen.findByText('a.csv');
    attach();
    await screen.findByText('b.csv');
    type('汇总一下');
    send();
    await screen.findByRole('button', { name: /^移除 a\.csv.*b\.csv$/ });
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![1]).toEqual({ look: false, scope_id: 's1' });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^移除/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['移除 a.csv和b.csv']));
  });

  it('a file picked beside a kept scope waits for the line after, and the line that went says so', async () => {
    pickFrom([async () => ({ handle: 'h-1', displayName: 'a.csv' }), async () => ({ handle: 'h-2', displayName: 'B.csv' })]);
    const answers: SendResult[] = [{ message: 'kept', scope_id: 's1' }, 'sent'];
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => answers.shift()!);
    render(<Composer {...props({ onSend, topicId: 'scope-and-b' })} />);
    attach();
    await screen.findByText('a.csv');
    type('汇总一下');
    send();
    await screen.findByRole('button', { name: '移除 a.csv' });
    attach();
    await screen.findByText('B.csv');
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![1]).toEqual({ look: false, scope_id: 's1' });
    expect(await screen.findByText(/1 个文件未随这句发出/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '移除 B.csv' })).toBeTruthy();
  });

  it('a look flag set and a quote chosen while a line is in flight stay once it is sent', async () => {
    let finish: (r: SendResult) => void = () => {};
    const onSend = vi.fn(() => new Promise<SendResult>((r) => (finish = r)));
    const onClearQuote = vi.fn();
    const sentQuote = { text: '第一句', turn_id: 't1', part: 'user' as const };
    const { rerender } = render(<Composer {...props({ onSend, topicId: 'flight', quote: sentQuote, onClearQuote })} />);
    type('回答');
    send();
    flag('附带当前屏幕识读');
    rerender(<Composer {...props({ onSend, topicId: 'flight', quote: { text: '另一句', turn_id: 't2', part: 'reply' }, onClearQuote })} />);
    await act(async () => finish('sent'));
    expect(box().value).toBe('');
    expect(screen.getByRole('button', { name: '移除屏幕识读' })).toBeTruthy();
    expect(onClearQuote).not.toHaveBeenCalled();
  });

  it('with personal_agent off a line leaves without the files in the tray and says why', async () => {
    pickFrom([async () => ({ handle: 'h-1', displayName: '销量.csv' })]);
    const onSend = vi.fn(async (_text: string, _options: SendOptions) => 'sent' as const);
    const { rerender } = render(<Composer {...props({ onSend, topicId: 'off-send' })} />);
    attach();
    await screen.findByText('销量.csv');
    act(() => setPlugins({ 'plugins.personal_agent': false }));
    rerender(<Composer {...props({ onSend, topicId: 'off-send' })} />);
    type('汇总一下');
    send();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![1]).toEqual({ look: false });
    expect(await screen.findByText(/无法附带文件/)).toBeTruthy();
  });

  it('text over 8000 characters is stopped here, with its reason', () => {
    const onSend = vi.fn(async () => 'sent' as const);
    render(<Composer {...props({ onSend, topicId: 'long' })} />);
    type('长'.repeat(8001));
    send();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText(/8000/)).toBeTruthy();
    type('长'.repeat(8000));
    send();
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

describe('a finished pick, drop or paste goes to the draft that asked for it', () => {
  it('a file picked in topic A lands in A even when B is open by then', async () => {
    let done: (h: PickedHandle) => void = () => {};
    pickFrom([() => new Promise((r) => (done = r))]);
    const { rerender } = render(<Composer {...props({ topicId: 'pick-a' })} />);
    attach();
    rerender(<Composer {...props({ topicId: 'pick-b' })} />);
    await act(async () => done({ handle: 'h-1', displayName: '销量.csv' }));
    expect(screen.queryByText('销量.csv')).toBeNull();
    rerender(<Composer {...props({ topicId: 'pick-a' })} />);
    expect(screen.getByText('销量.csv')).toBeTruthy();
  });

  it('a pasted image over 5 MiB is not read; a small one is', async () => {
    const base = createFakeBridge({ surface: 'main', still: true });
    const adoptPasted = vi.fn(async (items: Array<{ type: string; data: ArrayBuffer }>) => items.map((_, i) => ({ handle: `P${i}`, displayName: `p${i}.png`, size: 1 })));
    window.agenticComplex = { ...base, files: { ...base.files, adoptPasted } };
    render(<Composer {...props({ topicId: 'img' })} />);
    const big = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 5 * 1024 * 1024 + 1 });
    const read = vi.spyOn(big, 'arrayBuffer');
    const small = new File([new Uint8Array([1])], 'small.png', { type: 'image/png' });
    fireEvent.paste(box(), { clipboardData: { files: [big, small], getData: () => '' } });
    await waitFor(() => expect(adoptPasted).toHaveBeenCalledTimes(1));
    expect(read).not.toHaveBeenCalled();
    expect(adoptPasted.mock.calls[0]![0]).toHaveLength(1);
    expect(await screen.findByText(/1 个文件未能附加/)).toBeTruthy();
  });

  it('two drops adopted at once past 16 files give back the handles that did not fit and count them', async () => {
    const base = createFakeBridge({ surface: 'main', still: true });
    const done: Array<(h: DroppedHandle[]) => void> = [];
    const adoptDropped = vi.fn(() => new Promise<DroppedHandle[]>((r) => done.push(r)));
    const release = vi.fn(async (_handle: string) => {});
    window.agenticComplex = { ...base, files: { ...base.files, adoptDropped, release } };
    render(<Composer {...props({ topicId: 'two-drops' })} />);
    const batch = (tag: string) => Array.from({ length: 10 }, (_, i) => new File(['x'], `${tag}${i}.txt`, { type: 'text/plain' }));
    const handles = (tag: string) => Array.from({ length: 10 }, (_, i) => ({ handle: `${tag}${i}`, displayName: `${tag}${i}.txt`, size: 1 }));
    fireEvent.paste(box(), { clipboardData: { files: batch('a'), getData: () => '' } });
    fireEvent.paste(box(), { clipboardData: { files: batch('b'), getData: () => '' } });
    await waitFor(() => expect(adoptDropped).toHaveBeenCalledTimes(2));
    await act(async () => done[0]!(handles('a')));
    await act(async () => done[1]!(handles('b')));
    expect(release.mock.calls.map((c) => c[0])).toEqual(['b6', 'b7', 'b8', 'b9']);
    expect(screen.getByText(/4 个文件未能附加/)).toBeTruthy();
  });

  it('with personal_agent off adding files is disabled, as agentd makes no scope then; with it on adding files is enabled', () => {
    setPlugins({ 'plugins.personal_agent': false });
    const { rerender } = render(<Composer {...props({ topicId: 'plugin' })} />);
    fireEvent.click(screen.getByRole('button', { name: '附加' }));
    const item = screen.getByRole('menuitem', { name: /添加文件或图片/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toMatch(/已关闭：请在「功能」开启「派发任务与定时任务」/);
    fireEvent.keyDown(document, { key: 'Escape' });
    pluginsOn();
    rerender(<Composer {...props({ topicId: 'plugin' })} />);
    fireEvent.click(screen.getByRole('button', { name: '附加' }));
    expect(screen.getByRole('menuitem', { name: /添加文件或图片/ }).getAttribute('aria-disabled')).toBeNull();
  });
});

describe('injected text and drops are used once, by the topic they name', () => {
  it('an example put in after the user typed leaves the typed text', () => {
    const onDraftUsed = vi.fn();
    const { rerender } = render(<Composer {...props({ topicId: 'inj-c', onDraftUsed })} />);
    type('abc');
    rerender(<Composer {...props({ topicId: 'inj-c', draft: { text: '你能帮我做些什么？', topic: 'inj-c' }, onDraftUsed })} />);
    expect(box().value).toBe('abc');
    expect(onDraftUsed).toHaveBeenCalledTimes(1);
  });
});

describe('the main kernel does not gate the input', () => {
  it('fires /chat/prewarm at most once per conversation and turn', async () => {
    vi.useFakeTimers();
    const base = createFakeBridge({ surface: 'main', still: true });
    let prewarms = 0;
    window.agenticComplex = {
      ...base,
      agentd: {
        ...base.agentd,
        request: (method, path, body) => {
          if (method === 'POST' && path === '/chat/prewarm') prewarms += 1;
          return base.agentd.request(method, path, body);
        },
      },
    };
    try {
      const onSend = vi.fn(async () => 'sent' as const);
      render(<Composer {...props({ onSend, topicId: 'warm-a' })} />);
      type('你好');
      await act(async () => void vi.advanceTimersByTime(650));
      expect(prewarms).toBe(1);
      type('你好，再补充一句');
      await act(async () => void vi.advanceTimersByTime(650));
      expect(prewarms).toBe(1);
      await act(async () => void send());
      type('下一轮');
      await act(async () => void vi.advanceTimersByTime(650));
      expect(prewarms).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
