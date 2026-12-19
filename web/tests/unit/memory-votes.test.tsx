// 待确认's inbox on its own: which row the mail shows, what the keys and the foot keys confirm, and what the mail reads.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { Fact } from '../../src/domain';
import { stamp } from '../../src/pages/memory/model';
import { Votes, type VotesProps } from '../../src/pages/memory/Votes';
import { NOW } from '../../src/mock/fixtures';
import { ToastHost } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';

const HOUR = 3_600_000;

const fact = (id: string, text: string, evidence: string[] = [], recorded_at = NOW - HOUR): Fact => ({
  id,
  version: 1,
  owner: null,
  kind: 'preference',
  text,
  source: 'inferred_hypothesis',
  state: 'candidate',
  recorded_at,
  how: '',
  uses_today: 0,
  last_used_at: null,
  uses: [],
  evidence,
  episode_refs: [],
  locked: false,
  quiet: false,
});

const A = fact('a', '周报按项目分组');
const B = fact('b', '写代码时少说话');

let reply: (path: string) => Promise<{ status: number; body: unknown }>;

beforeEach(() => {
  stubMatchMedia();
  reply = () => new Promise(() => {});
  vi.spyOn(getBridge().agentd, 'request').mockImplementation(((_m: string, path: string) => reply(path)) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(over: Partial<VotesProps> = {}) {
  const props: VotesProps = {
    asks: [A, B],
    now: NOW,
    still: true,
    interactive: true,
    onConfirm: vi.fn(() => Promise.resolve(true)),
    onFix: vi.fn(() => Promise.resolve(true)),
    onDeny: vi.fn(() => Promise.resolve(true)),
    ...over,
  };
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Votes {...props} />
      <ToastHost />
    </QueryClientProvider>,
  );
  return props;
}

const ask = (id: string) => document.querySelector(`[data-ask="${id}"]`) as HTMLElement;
const askRow = (id: string) => within(ask(id)).getByRole('button');
const detail = () => screen.getByRole('complementary');
const editor = () => within(detail()).getByRole('textbox', { name: '修改内容' }) as HTMLTextAreaElement;
const bar = () => screen.getByRole('group', { name: '待确认操作' });
const key = (name: string) => within(bar()).getByRole('button', { name });

describe('memory › 待确认 inbox', () => {
  it('确认并记住 keeps an edited sentence as edited, key 1 too; 全部确认 leaves the edited row alone', async () => {
    const p = mount();
    fireEvent.change(editor(), { target: { value: '周报按客户分组' } });
    fireEvent.click(key('全部确认'));
    await waitFor(() => expect(p.onConfirm).toHaveBeenCalledTimes(1));
    expect(p.onConfirm).toHaveBeenCalledWith(B);
    expect(p.onFix).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: '1' });
    await waitFor(() => expect(p.onFix).toHaveBeenCalledWith(A, '周报按客户分组'));
    expect(p.onConfirm).not.toHaveBeenCalledWith(A);
  });

  it('确认并记住 is off while the field is empty', async () => {
    const p = mount();
    fireEvent.change(editor(), { target: { value: '  ' } });
    expect(key('确认并记住').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(key('确认并记住'));
    fireEvent.keyDown(window, { key: '1' });
    await act(async () => {});
    expect(p.onConfirm).not.toHaveBeenCalled();
    expect(p.onFix).not.toHaveBeenCalled();
  });

  it('a trailing space is no edit: 全部确认 still confirms that row', async () => {
    const p = mount();
    fireEvent.change(editor(), { target: { value: `${A.text} ` } });
    fireEvent.click(key('全部确认'));
    await waitFor(() => expect(p.onConfirm).toHaveBeenCalledTimes(2));
    expect(p.onConfirm).toHaveBeenCalledWith(A);
  });

  it('opens on the row it was asked to show', () => {
    mount({ initialSel: 'b' });
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
  });

  it('the row on show stays on show when an undo puts an earlier row back', async () => {
    mount();
    fireEvent.click(key('不记录'));
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect((askRow('a') as HTMLButtonElement).disabled).toBe(false));
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
  });

  it('the mail time is when the candidate was recorded, not when its chat run started', async () => {
    const recorded = NOW - 2 * HOUR;
    const started = NOW - 30 * HOUR;
    reply = () => Promise.resolve({ status: 200, body: { run_id: 'r1', started_at: started / 1000, finished_at: null, state: 'committed', prompt_version: 'x', detail: { user_input: '按项目分组吧', proposals: [] } } });
    mount({ asks: [fact('a', A.text, ['agent_run:r1'], recorded)] });
    await waitFor(() => expect(detail().textContent).toContain('你在对话里说：「按项目分组吧」'));
    expect(stamp(started, NOW)).not.toBe(stamp(recorded, NOW));
    expect(detail().querySelector('header em')?.textContent).toBe(stamp(recorded, NOW));
    // The row says where it was read from and when that was.
    expect(askRow('a').textContent).toContain(`从${stamp(started, NOW)} 的对话里推断`);
  });

  it('counts the new rows: a candidate first recorded today is new, one from an earlier day is not', () => {
    mount({ asks: [A, fact('b', B.text, [], NOW - 30 * HOUR)] });
    expect(askRow('a').getAttribute('aria-description')).toBe('新');
    expect(ask('a').querySelector('[data-new]')?.textContent).toBe('NEW');
    expect(ask('b').querySelector('[data-new]')).toBeNull();
    expect(bar().textContent).toContain('2 条里有 1 条是新的');
  });

  it('while the chat run is still being read the source says so, not that it expired', () => {
    mount({ asks: [fact('a', A.text, ['agent_run:r1'])] });
    expect(detail().textContent).not.toContain('原文仅保留 48 小时');
    expect(detail().textContent).toContain('读取中');
  });

  it('with memory off the foot keys are off and key 1 confirms nothing', async () => {
    const p = mount({ interactive: false });
    for (const name of ['不记录', '全部确认', '确认并记住']) expect(key(name).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(key('全部确认'));
    fireEvent.keyDown(window, { key: '1' });
    fireEvent.keyDown(window, { key: '3' });
    await act(async () => {});
    expect(p.onConfirm).not.toHaveBeenCalled();
    expect(p.onDeny).not.toHaveBeenCalled();
  });
});
