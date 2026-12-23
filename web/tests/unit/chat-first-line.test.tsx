import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { MockResponse, MockRoute } from '../../src/mock';
import { WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { box, chatBridge, mountChat, press, tab, topics, type } from './chatPage';

type Row = (typeof WIRE_CONVERSATIONS)[number];

/** agentd's topics as history.py keeps them: one selected per character; a switch, or a list of the present character, makes one when she has none. */
function agentd(refused?: { stage: 'avatar'; reason: string }) {
  const rows: Row[] = WIRE_CONVERSATIONS.filter((c) => c.character_id === 'si');
  const actives: Record<string, string> = { si: rows.find((c) => c.active)!.id };
  let made = 0;
  let present = 'si';
  const said: Array<{ id: string; text: string }> = [];
  const gates: Partial<Record<'list' | 'say', Promise<void>>> = {};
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
        // Only the page's read of a tab waits; the send's own read names no character.
        if (query.has('character') && who !== 'si') await gates.list;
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
        await gates.say;
        return { status: 202, body: { line_id: `line-${said.length}`, generation: 1, run_id: `run-${said.length}` } };
      },
    },
  ];
  chatBridge(routes, (base) => ({
    // character_switch.py _swap_held: the switch commits her active topic, made when she has none.
    character: {
      ...base.character,
      switchTo: async (id) => {
        if (refused) return { ok: false, ...refused };
        const r = await base.character.switchTo(id);
        if (r.ok) ensure((present = id));
        return r;
      },
    },
  }));
  /** Holds `which` until the returned function is called. */
  const hold = (which: 'list' | 'say') => {
    let open = () => {};
    gates[which] = new Promise<void>((r) => (open = r));
    return open;
  };
  return { of, said, hold };
}

const open = async (thread: HTMLElement, name: string) => {
  fireEvent.click(tab(name));
  await within(thread).findByRole('button', { name: '早上好呀' });
};
const sendSwapped = async (thread: HTMLElement, text: string) => {
  type(thread, text);
  press(thread);
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '切换并发送' }));
};

describe('the first line of a character with no topic', () => {
  it('goes to one new topic, and what is typed meanwhile stays in the input', async () => {
    const s = agentd();
    const thread = await mountChat('', '周报整理');
    await open(thread, '佩丽卡');
    const listed = s.hold('list');
    const answered = s.hold('say');
    await sendSwapped(thread, '在吗');
    await waitFor(() => expect(s.said).toEqual([{ id: 'made-1', text: '在吗' }]));
    expect(s.of('voice_a')).toHaveLength(1);
    type(thread, '还有一件事');
    await act(async () => listed());
    await within(topics()).findAllByText('新对话');
    await act(async () => answered());
    expect(box(thread).value).toBe('还有一件事');
    press(thread);
    await waitFor(() => expect(s.said).toHaveLength(2));
  });

  it('that failed says why she could not come, and is kept with her, not with another character without topics', async () => {
    const s = agentd({ stage: 'avatar', reason: 'pack_clip_missing: clips/idle.bin' });
    const thread = await mountChat('', '周报整理');
    await open(thread, '陈千语');
    await sendSwapped(thread, '你好');
    expect(await within(thread).findByRole('button', { name: /重新发送/ })).toBeTruthy();
    expect(within(thread).getByText(/角色包缺少它要用的动作文件/)).toBeTruthy();
    expect(s.said).toEqual([]);
    await open(thread, '佩丽卡');
    expect(within(thread).queryByRole('button', { name: /重新发送/ })).toBeNull();
    await open(thread, '陈千语');
    expect(within(thread).getByRole('button', { name: /重新发送/ })).toBeTruthy();
  });
});
