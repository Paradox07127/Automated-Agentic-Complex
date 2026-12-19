import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockResponse, MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { ChatPage } from '../../src/pages/chat/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

// The first line of a character with no topic yet: it opens one topic, stays on screen while the list catches up, and her input is her own.

beforeEach(() => {
  pluginsOn();
  notifyManager.setScheduler(queueMicrotask);
});
afterEach(() => {
  notifyManager.setScheduler(defaultScheduler);
  pluginsReset();
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

type Row = (typeof WIRE_CONVERSATIONS)[number];

/** agentd's topics as history.py keeps them: one selected per character, a switch or a list of the present character selects a new one when she has none. */
function agentd() {
  const rows: Row[] = WIRE_CONVERSATIONS.filter((c) => c.character_id === 'si').map((c) => ({ ...c }));
  const actives: Record<string, string> = { si: rows.find((c) => c.active)!.id };
  let made = 0;
  let present = 'si';
  const said: Array<{ id: string; text: string }> = [];
  const gates = { list: null as Promise<void> | null, say: null as Promise<void> | null };
  const create = (who: string): Row => {
    const row: Row = { ...rows[0]!, id: `made-${++made}`, character_id: who, title: '新对话', pinned: false, archived: false, revision: 1, turn_count: 0, preview: '', active: true };
    rows.unshift(row);
    actives[who] = row.id;
    return row;
  };
  const ensure = (who: string) => void (actives[who] ?? create(who));
  const of = (who: string) => rows.filter((c) => c.character_id === who).map((c) => ({ ...c, active: actives[who] === c.id }));
  const routes: MockRoute[] = [
    {
      method: 'GET',
      path: '/conversations',
      handler: async ({ query }) => {
        const who = query.get('character') ?? present;
        // A held list is the page's read of a tab; the send's own read of the present character's topics names none.
        if (gates.list && query.has('character') && who !== 'si') await gates.list;
        if (who === present) ensure(who);
        return { status: 200, body: { conversations: of(who), busy: false } };
      },
    },
    { method: 'POST', path: '/conversations', handler: ({ body }) => ({ status: 201, body: create((body as { character_id?: string }).character_id ?? present) }) },
    { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: [], before: null } }) },
    {
      method: 'POST',
      path: '/conversations/:id/messages',
      handler: async ({ params, body }): Promise<MockResponse> => {
        said.push({ id: params.id!, text: (body as { text: string }).text });
        if (gates.say) await gates.say;
        return { status: 202, body: { line_id: `line-${said.length}`, generation: 1, run_id: `run-${said.length}` } };
      },
    },
  ];
  /** Holds `which` until the returned function is called. */
  const hold = (which: 'list' | 'say') => {
    let open = () => {};
    gates[which] = new Promise<void>((r) => (open = r));
    return () => {
      gates[which] = null;
      open();
    };
  };
  return { routes, rows: of, said, hold, switched: (who: string) => ((present = who), ensure(who)) };
}

function bridge(s: ReturnType<typeof agentd>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({ surface: 'main', still: true, routes: s.routes });
  const calls: string[] = [];
  const adopted = vi.fn(async (files: File[]) => files.map((f) => ({ handle: `h-${f.name}`, displayName: f.name, size: f.size })));
  window.agenticComplex = {
    ...base,
    agentd: { ...base.agentd, request: (method, path, body) => (calls.push(`${method} ${path}`), base.agentd.request(method, path, body)) },
    // character_switch.py _swap_held: the switch commits her active topic, made when she has none.
    character: {
      ...base.character,
      switchTo: async (id) => {
        const r = await base.character.switchTo(id);
        if (r.ok) s.switched(id);
        return r;
      },
    },
    files: { ...base.files, adoptDropped: adopted },
    feed: { subscribe: () => () => {} },
  };
  return { calls, adopted };
}

async function mount() {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(screen.getByRole('navigation', { name: '话题' })).findByText('周报整理');
  return thread;
}

const tab = (name: string) => within(screen.getByRole('tablist', { name: '角色' })).getByRole('tab', { name: new RegExp(`^${name}`) });
const box = (thread: HTMLElement) => within(thread).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
const type = (thread: HTMLElement, text: string) => fireEvent.change(box(thread), { target: { value: text } });
const open = async (thread: HTMLElement, name: string) => {
  fireEvent.click(tab(name));
  await within(thread).findByRole('button', { name: '早上好呀' });
};
const sendSwapped = async (thread: HTMLElement, text: string) => {
  type(thread, text);
  fireEvent.click(within(thread).getByRole('button', { name: '发送' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '切换并发送' }));
};

describe('the first line of a character with no topic', () => {
  it('goes to the one topic the switch gave her, and opens no second one', async () => {
    const s = agentd();
    bridge(s);
    const thread = await mount();
    await open(thread, '佩丽卡');
    await sendSwapped(thread, '在吗');
    await waitFor(() => expect(s.said).toHaveLength(1));
    expect(s.rows('voice_a').map((c) => c.id)).toEqual(['made-1']);
    expect(s.said).toEqual([{ id: 'made-1', text: '在吗' }]);
  });

  it('stays on screen, with no example lines and no owner lookup, until the list names the topic it opened', async () => {
    const s = agentd();
    const b = bridge(s);
    const thread = await mount();
    await open(thread, '佩丽卡');
    const release = s.hold('list');
    await sendSwapped(thread, '在吗');
    await waitFor(() => expect(s.said).toHaveLength(1));
    await act(async () => {});
    expect(within(thread).getByText('在吗')).toBeTruthy();
    expect(within(thread).queryByRole('button', { name: '早上好呀' })).toBeNull();
    expect(b.calls.filter((c) => c === 'GET /conversations?character=cedar')).toEqual([]);
    await act(async () => release());
    await within(screen.getByRole('navigation', { name: '话题' })).findByText('新对话');
    expect(within(thread).getByText('在吗')).toBeTruthy();
    expect(b.calls.filter((c) => c === 'GET /conversations?character=cedar')).toEqual([]);
  });

  it('keeps each empty character her own draft', async () => {
    const s = agentd();
    bridge(s);
    const thread = await mount();
    await open(thread, '佩丽卡');
    type(thread, '给甲的');
    await open(thread, '陈千语');
    expect(box(thread).value).toBe('');
    type(thread, '给丙的');
    await open(thread, '佩丽卡');
    expect(box(thread).value).toBe('给甲的');
    await open(thread, '陈千语');
    expect(box(thread).value).toBe('给丙的');
  });

  it('carries what was typed during the first send over to the topic it opened', async () => {
    const s = agentd();
    bridge(s);
    const thread = await mount();
    await open(thread, '佩丽卡');
    const listed = s.hold('list');
    const answered = s.hold('say');
    await sendSwapped(thread, '在吗');
    await waitFor(() => expect(s.said).toHaveLength(1));
    type(thread, '在吗，还有一件事');
    await act(async () => listed());
    await within(screen.getByRole('navigation', { name: '话题' })).findAllByText('新对话');
    await act(async () => answered());
    await waitFor(() => expect(within(thread).getByRole('button', { name: '发送' }).getAttribute('aria-busy')).not.toBe('true'));
    expect(box(thread).value).toBe('在吗，还有一件事');
  });

  it('keeps a line that failed before it had a topic with her, not with another empty character', async () => {
    const s = agentd();
    bridge(s);
    const thread = await mount();
    // The fake desktop refuses to bring 陈千语 out.
    await open(thread, '陈千语');
    await sendSwapped(thread, '你好');
    expect(await within(thread).findByText('你好')).toBeTruthy();
    expect(within(thread).getByRole('button', { name: /重新发送/ })).toBeTruthy();
    await open(thread, '佩丽卡');
    expect(within(thread).queryByRole('button', { name: /重新发送/ })).toBeNull();
    expect(within(thread).getByRole('button', { name: '发送' }).getAttribute('aria-busy')).toBeNull();
    await open(thread, '陈千语');
    expect(within(thread).getByRole('button', { name: /重新发送/ })).toBeTruthy();
    expect(s.rows('cedar')).toEqual([]);
  });

  it('takes a file dropped on her input into its tray', async () => {
    const s = agentd();
    const b = bridge(s);
    const thread = await mount();
    await open(thread, '佩丽卡');
    const kept = fireEvent.drop(thread, { dataTransfer: { files: [new File(['x'], '名单.xlsx')], types: ['Files'] } });
    expect(kept).toBe(false);
    expect(await within(thread).findByText('名单.xlsx')).toBeTruthy();
    expect(b.adopted).toHaveBeenCalledTimes(1);
    await open(thread, '陈千语');
    expect(within(thread).queryByText('名单.xlsx')).toBeNull();
    await open(thread, '佩丽卡');
    expect(within(thread).getByText('名单.xlsx')).toBeTruthy();
  });
});
