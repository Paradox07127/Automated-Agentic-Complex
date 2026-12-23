import { get, seg } from '../../bridge/agentd';
import { readConversations } from '../../data/conversations';
import { dayKey, secToMs, type WireTurn } from '../../domain';

/** A conversation of a day. */
export interface DayConv {
  id: string;
  title: string;
  /** When each of its turns that day started; null when they could not be read. */
  turns: number[] | null;
}

/** The turns of `day`, read from the newest page back to the first that starts before it. */
async function turnsOf(id: string, day: string): Promise<number[]> {
  const out: number[] = [];
  let before: number | null = null;
  do {
    const page: { turns: WireTurn[]; before: number | null } = await get(`/conversations/${seg(id)}/turns${before != null ? `?before=${before}` : ''}`);
    const starts = page.turns.map((t) => secToMs(t.started_at));
    out.push(...starts.filter((t) => dayKey(t) === day));
    before = starts[0] !== undefined && dayKey(starts[0]) < day ? null : page.before;
  } while (before != null);
  return out;
}

export async function readConvs(day: string): Promise<DayConv[]> {
  const { conversations } = await readConversations();
  // updated_at is the last turn's end, so a conversation that went on after the day still holds that day's turns.
  const rows = conversations.filter((c) => !c.archived && dayKey(secToMs(c.updated_at)) >= day && dayKey(secToMs(c.created_at)) <= day);
  return Promise.all(rows.map(async (c) => ({ id: c.id, title: c.title, turns: await turnsOf(c.id, day).catch(() => null) })));
}
