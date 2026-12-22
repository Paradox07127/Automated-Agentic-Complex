import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { Fact } from '../../src/domain';
import { Votes, type VotesProps } from '../../src/pages/memory/Votes';
import { NOW } from '../../src/mock/fixtures';
import { ToastHost } from '../../src/shell/toast';
import { stubMatchMedia } from './mediaStub';
import { isDisabled } from './dom';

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
  use_count: 0,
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

  it('keeps no place or timer for a candidate once it is neither listed nor on its way out', async () => {
    // The inbox's own bookkeeping maps hold numbers (places, timer handles) or functions under a candidate's id.
    const kept = new Set<Map<unknown, unknown>>();
    const set = Map.prototype.set;
    vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      if (k === 'a' && (typeof v === 'number' || typeof v === 'function')) kept.add(this);
      return set.call(this, k, v);
    });
    const props: VotesProps = { asks: [A, B], now: NOW, still: true, interactive: true, onConfirm: vi.fn(() => Promise.resolve(true)), onFix: vi.fn(() => Promise.resolve(true)), onDeny: vi.fn(() => Promise.resolve(true)) };
    const client = createQueryClient();
    const { rerender } = render(<QueryClientProvider client={client}><Votes {...props} /><ToastHost /></QueryClientProvider>);
    fireEvent.click(key('不记录'));
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(isDisabled(askRow('a'))).toBe(false));
    rerender(<QueryClientProvider client={client}><Votes {...props} asks={[B]} /><ToastHost /></QueryClientProvider>);
    expect(kept.size).toBeGreaterThan(0);
    expect([...kept].filter((m) => m.has('a'))).toEqual([]);
  });

  it('the row on show stays on show when an undo puts an earlier row back', async () => {
    mount();
    fireEvent.click(key('不记录'));
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(isDisabled(askRow('a'))).toBe(false));
    expect(detail().getAttribute('aria-label')).toBe(`待确认记忆：${B.text}`);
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
