import { get, seg } from '../../bridge/agentd';
import { readConversations } from '../../data/conversations';
import { readEpisodes } from '../../data/episodes';
import i18next from '../../i18n';
import { dayKey, isoToMs, secToMs, type WireEpisode, type WireTurn } from '../../domain';

/** One activity segment of today (`/episodes`): its main app and title. */
export interface DayEpisode {
  id: string;
  t0: number;
  t1: number;
  app: string;
  title: string;
}

/** A conversation touched today, with today's turn times and its last reply. */
export interface DayConv {
  id: string;
  title: string;
  /** The active conversation while a turn runs (list's top-level `busy`). */
  busy: boolean;
  updated_at: number;
  turn_count: number;
  turns: Array<{ t0: number; t1: number }>;
  /** null when no turn has a reply; undefined when its turns could not be read. */
  last?: string | null;
}

/** The brief's reads; a null region could not be read and the rest still shows. */
export interface OverviewBrief {
  episodes: DayEpisode[] | null;
  convs: DayConv[] | null;
}

const settle = async <T>(p: Promise<T>): Promise<T | null> => {
  try {
    return await p;
  } catch {
    return null;
  }
};

const episodeOf = (e: WireEpisode): DayEpisode => ({ id: String(e.id), t0: isoToMs(e.start), t1: isoToMs(e.end), app: e.apps?.[0] ?? i18next.t('overview:load.otherApp'), title: e.title });

type TurnPage = { turns: WireTurn[]; before: number | null };

/** A conversation's turns from the newest back to the first page that starts before `day`; null when a page fails. */
async function turnsSince(id: string, day: string): Promise<WireTurn[] | null> {
  const out: WireTurn[] = [];
  let before: number | null = null;
  do {
    const page: TurnPage | null = await settle(get<TurnPage>(`/conversations/${seg(id)}/turns${before != null ? `?before=${before}` : ''}`));
    if (!page) return null;
    out.unshift(...page.turns);
    before = page.turns.length > 0 && dayKey(secToMs(page.turns[0]!.started_at)) < day ? null : page.before;
  } while (before != null);
  return out;
}

export async function readConvs(now: number): Promise<DayConv[] | null> {
  const list = await settle(readConversations());
  if (!list) return null;
  const today = dayKey(now);
  // updated_at is the last turn's end, so a conversation that went on after the day still holds that day's turns.
  const rows = list.conversations
    .filter((c) => !c.archived && dayKey(secToMs(c.updated_at)) >= today && dayKey(secToMs(c.created_at)) <= today)
    .sort((a, b) => b.updated_at - a.updated_at);
  return Promise.all(
    rows.map(async (c): Promise<DayConv> => {
      const r = await turnsSince(c.id, today);
      const turns = (r ?? []).filter((t) => dayKey(secToMs(t.started_at)) === today);
      const last = r ? ([...r].reverse().find((t) => t.reply)?.reply ?? null) : undefined;
      return {
        id: c.id,
        title: c.title,
        busy: c.active && !!list.busy,
        updated_at: secToMs(c.updated_at),
        turn_count: c.turn_count,
        turns: turns.map((t) => ({ t0: secToMs(t.started_at), t1: secToMs(t.ended_at ?? t.started_at) })),
        last,
      };
    }),
  );
}

/** `/episodes`, and today's conversations and their turns. */
export async function loadBrief(now: number): Promise<OverviewBrief> {
  const [episodes, convs] = await Promise.all([settle(readEpisodes(dayKey(now))), readConvs(now)]);
  return { episodes: episodes && episodes.episodes.map(episodeOf).sort((a, b) => a.t0 - b.t0), convs };
}
