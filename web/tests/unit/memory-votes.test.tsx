// 待确认's inbox on its own: which row the detail shows, what the keys and the foot bar confirm, and what the detail reads.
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
    onJump: () => {},
    legend: [],
    manage: null,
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
const detail = () => screen.getByRole('complementary');
const editor = () => within(detail()).getByRole('textbox', { name: '修改内容' }) as HTMLTextAreaElement;
const bar = () => screen.getByRole('group', { name: '待确认操作' });

describe('memory › 待确认 inbox', () => {
  it('a row whose sentence was edited is not confirmed with the old sentence by its check or key 1', async () => {
    const p = mount();
    fireEvent.change(editor(), { target: { value: '周报按客户分组' } });
    const check = within(ask('a')).getByRole('button', { name: '确认并记住' });
    expect(check.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(check);
    fireEvent.keyDown(window, { key: '1' });
    await act(async () => {});
    expect(p.onConfirm).not.toHaveBeenCalled();
    expect(editor().value).toBe('周报按客户分组');
  });

  it('a trailing space is no edit: 全部确认 still confirms that row', async () => {
    const p = mount();
    fireEvent.change(editor(), { target: { value: `${A.text} ` } });
    fireEvent.click(within(bar()).getByRole('button', { name: '全部确认' }));
    await waitFor(() => expect(p.onConfirm).toHaveBeenCalledTimes(2));
    expect(p.onConfirm).toHaveBeenCalledWith(A);
  });

  it('opens on the row it was asked to show', () => {
    mount({ initialSel: 'b' });
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
  });

  it('the row on show stays on show when an undo puts an earlier row back', async () => {
    mount();
    fireEvent.click(within(bar()).getByRole('button', { name: '不记录' }));
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(within(ask('a')).queryByRole('button', { name: '确认并记住' })).toBeTruthy());
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
  });

  it('记录时间 is when the candidate was recorded, not when its chat run started', async () => {
    const recorded = NOW - 2 * HOUR;
    const started = NOW - 30 * HOUR;
    reply = () => Promise.resolve({ status: 200, body: { run_id: 'r1', started_at: started / 1000, finished_at: null, state: 'committed', prompt_version: 'x', detail: { user_input: '按项目分组吧', proposals: [] } } });
    mount({ asks: [fact('a', A.text, ['agent_run:r1'], recorded)] });
    await waitFor(() => expect(detail().textContent).toContain('按项目分组吧'));
    const at = [...detail().querySelectorAll('dt')].find((dt) => dt.textContent === '记录时间')?.nextElementSibling;
    expect(stamp(started, NOW)).not.toBe(stamp(recorded, NOW));
    expect(at?.textContent).toBe(stamp(recorded, NOW));
  });

  it('while the chat run is still being read the source says so, not that it expired', () => {
    mount({ asks: [fact('a', A.text, ['agent_run:r1'])] });
    expect(detail().textContent).not.toContain('原文仅保留 48 小时');
    expect(detail().textContent).toContain('读取中');
  });

  it('with memory off the foot bar is off and key 1 confirms nothing', async () => {
    const p = mount({ interactive: false });
    for (const name of ['不记录', '全部确认']) expect(within(bar()).getByRole('button', { name }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(bar()).getByRole('button', { name: '全部确认' }));
    fireEvent.keyDown(window, { key: '1' });
    fireEvent.keyDown(window, { key: '3' });
    await act(async () => {});
    expect(p.onConfirm).not.toHaveBeenCalled();
    // A row put aside by 不用记 loses its check while the undo window runs.
    expect(within(ask('a')).getByRole('button', { name: '确认并记住' })).toBeTruthy();
  });
});
