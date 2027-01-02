import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { del, post, put } from '../../src/bridge/agentd';
import { createQueryClient } from '../../src/data/queryClient';
import { toast } from '../../src/shell/toast';
import { FACTS_KEY, type MemoryView } from '../../src/data/memory';
import { useActions, type ObserveActions } from '../../src/features/observe/useActions';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));
vi.mock('../../src/bridge/agentd', async (original) => ({ ...(await original<typeof import('../../src/bridge/agentd')>()), post: vi.fn(), put: vi.fn(), del: vi.fn() }));

const EPISODE = { id: 'ep-1', start: 0, end: 60_000, title: '修 HostLink', apps: [] };

function mount(qc = createQueryClient()) {
  const out: { act: ObserveActions | null } = { act: null };
  function Probe() {
    out.act = useActions();
    return <>{out.act.confirmNode}</>;
  }
  render(
    <QueryClientProvider client={qc}>
      <Probe />
    </QueryClientProvider>,
  );
  return () => out.act!;
}

/** The second argument of the last toast. */
const lastOpts = () => vi.mocked(toast).mock.calls.at(-1)?.[1];

afterEach(() => {
  cleanup();
  vi.mocked(toast).mockReset();
  vi.mocked(post).mockReset();
  vi.mocked(put).mockReset();
  vi.mocked(del).mockReset();
});

describe('observe actions', () => {
  it('offers 撤销 for an exclusion that added something, and takes back just that', async () => {
    const qc = createQueryClient();
    const actions = mount(qc);
    vi.mocked(post).mockResolvedValueOnce({ added: [], deleted: { events: 0, context: 0, observations: 0 } });
    act(() => actions().exclude('Code'));
    act(() => screen.getByRole('button', { name: '排除此应用' }).click());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastOpts()).toEqual({});
    // The undo of a rule that was there before would take that rule away.
    const added = [{ field: 'app_names', value: 'Code' }, { field: 'bundle_ids', value: 'code.exe' }];
    vi.mocked(post).mockResolvedValueOnce({ added, deleted: { events: 0, context: 0, observations: 0 } });
    act(() => actions().exclude('Code'));
    act(() => screen.getByRole('button', { name: '排除此应用' }).click());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(post).toHaveBeenLastCalledWith('/blacklist', { field: 'app_names', value: 'Code', delete_existing: false });
    expect(lastOpts()?.action?.label).toBe('撤销');
    vi.mocked(del).mockResolvedValue({ removed: true });
    act(() => lastOpts()?.action?.onClick?.());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(3));
    expect(vi.mocked(del).mock.calls).toEqual(added.map((entry) => ['/blacklist', entry]));
    // One of them fails first: the list is read again once the other is gone too.
    let gone!: (r: { removed: boolean }) => void;
    vi.mocked(del).mockReset().mockRejectedValueOnce(new Error('unavailable')).mockImplementationOnce(() => new Promise((r) => (gone = r)));
    vi.mocked(post).mockResolvedValueOnce({ added, deleted: { events: 0, context: 0, observations: 0 } });
    act(() => actions().exclude('Code'));
    act(() => screen.getByRole('button', { name: '排除此应用' }).click());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(4));
    const read = vi.spyOn(qc, 'invalidateQueries');
    await act(async () => lastOpts()?.action?.onClick?.());
    expect(read).not.toHaveBeenCalled();
    await act(async () => gone({ removed: true }));
    expect(read).toHaveBeenCalled();
    expect(lastOpts()?.severity).toBe('danger');
  });

  it('a deleted episode drops the briefing and timeline copies of it too', async () => {
    const qc = createQueryClient();
    qc.setQueryData(['overview', 'snapshot'], {});
    qc.setQueryData(['today', 'l1', '2026-11-20'], [{ id: 'ep-1' }]);
    const actions = mount(qc);
    vi.mocked(del).mockResolvedValueOnce({ facts: 0 });
    act(() => actions().deleteEpisode(EPISODE, 0, () => {}));
    act(() => screen.getByRole('button', { name: '删除片段' }).click());
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已删除片段'));
    await waitFor(() => expect(qc.getQueryData(['overview', 'snapshot'])).toBeUndefined());
    expect(qc.getQueryData(['today', 'l1', '2026-11-20'])).toBeUndefined();
  });

  it('says before a deletion that the memories made from the episode go too, also while they load', () => {
    const qc = createQueryClient();
    const actions = mount(qc);
    act(() => actions().deleteEpisode(EPISODE, 0, () => {}));
    expect(screen.getByText('该片段的摘要将被删除，相关记忆亦将删除。')).toBeTruthy();
    act(() => qc.setQueryData<MemoryView>(FACTS_KEY, { recording: true, facts: [], counts: { asserted_by_user: 0, confirmed_by_user: 0, observed_context: 0, inferred_hypothesis: 0 } }));
    act(() => actions().deleteEpisode(EPISODE, 2, () => {}));
    expect(screen.getByText('该片段的摘要将被删除，由其生成的 2 条记忆亦将一并删除。')).toBeTruthy();
  });

  it('names what it cleared and what it could not when only some kinds clear', async () => {
    const actions = mount();
    vi.mocked(del).mockImplementation(async (path: string) => {
      if (path === '/context/items/window_text') throw new Error('boom');
      return {};
    });
    act(() => actions().clearItems(['view', 'window_text']));
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast).mock.calls[0]![0]).toMatch(/^已清除截图 │ 未能清除窗口文字：.+ │ 可再点「清除」重试$/);
  });
});
