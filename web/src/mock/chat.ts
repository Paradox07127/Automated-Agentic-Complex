import { replyText } from '../bridge/fake/feed';
import type { WireConversation, WireTurn } from '../domain/wire';
import { atS, CHARACTERS, DAY, NOW, WIRE_CONVERSATIONS, WIRE_CONVERSATIONS_BUSY, WIRE_RUNS, wireTurn } from './fixtures';
import { C1_TURNS, FILES_CONVS, FILES_TURNS, MEETUP, MEETUP_CONV, MEETUP_TURNS, OTHER_CONVS, OTHER_TURNS, S1, SPARSE_CONV, SPARSE_TURNS } from './fixtures/chatDemo';
import { bad, never, obj, ok } from './respond';
import type { MockRoute } from './types';
import { C1, C2, C3, C4, C5, C6, C7, C8, CHARACTER } from './fixtures/ids';
import { hashQuery, pageAsks } from '../ui/pageQuery';

// Chat page endpoints in agentd's shapes (control_panel.py, history.py Conversations). `state=error` and
// `demo=sendfail` in the page URL select the error demos, `demo=sparse` the one-conversation list, `demo=files` replies that left files,
// `demo=pilot` a topic a bot answers in.

const DAY_S = DAY / 1000;

const HISTORY: Record<string, WireTurn[]> = {
  [C2]: [
    wireTurn(198, 'tr198', 'text', 'HostLink 重连要多久？', '从断开到重连成功平均 2.4 s，最长一次 6.1 s。', atS(10, 42), atS(10, 43)),
    wireTurn(199, 'tr199', 'text', '断线前后 CPU 有异常吗？', '没有，断线前后 CPU 都在 12% 上下。', atS(10, 55), atS(10, 56)),
    wireTurn(200, 'tr200', 'text', '把重连日志的级别调到 debug。', '已改为 debug，下次断线会记下每次握手。', atS(11, 5), atS(11, 6)),
    wireTurn(201, 'tr201', 'text', 'HostLink 又断了，帮我看看日志。', '日志里 11:38 心跳连续 3 次超时，之后重连成功。超时阈值是 1.5 s，网络抖动时偏紧。', atS(11, 38), atS(11, 40)),
  ],
  [C3]: [wireTurn(181, 'tr181', 'text', '十月的开销先按类别归一下。', '好的，我先读 10 月账单，按餐饮、交通、订阅和其他四类归类。', atS(9, 10), atS(9, 12))],
  [C4]: [wireTurn(121, 'tr121', 'text', 'Metal 帧率在 120 Hz 下掉到 90 多，帮我看看。', '主要耗时在阴影 pass，降一级阴影分辨率后 p95 回到 7.9 ms。', atS(16, 2) - 2 * DAY_S, atS(16, 5) - 2 * DAY_S)],
  [C5]: [wireTurn(61, 'tr61', 'text', '搬家要准备什么，列个清单。', '按「搬家前一周 / 前一天 / 当天」三段列好了，放在对话里。', atS(20, 38) - 8 * DAY_S, atS(20, 40) - 8 * DAY_S)],
};

const PILOT_CONV = 'c9b8a7f6e5d4c3b2a1f0e9d8c7b6a500';

const archived = (id: string, title: string, days: number): WireConversation => ({
  id,
  character_id: CHARACTER,
  title,
  pinned: false,
  archived: true,
  revision: 3,
  created_at: atS(10, 0) - days * DAY_S,
  updated_at: atS(11, 0) - days * DAY_S,
  turn_count: 6,
  pilot: null,
  active: false,
  preview: '',
});

const TURNS: Record<string, WireTurn[]> = { [C1]: C1_TURNS, [S1]: SPARSE_TURNS, [MEETUP]: MEETUP_TURNS, ...HISTORY, ...OTHER_TURNS, ...FILES_TURNS };

/** history.py Conversations `preview`: the last turn's reply, else its user text, whitespace collapsed, cut at 60. */
const previewOf = (turns: WireTurn[] | undefined, fallback: string) => {
  const last = turns?.at(-1);
  return last ? (last.reply || last.user_text).replace(/\s+/g, ' ').trim().slice(0, 60) : fallback;
};

/** C1 shows its last four turns of 13, so the replies read as turns 10–13. */
const ROWS: WireConversation[] = [
  ...WIRE_CONVERSATIONS.map((c) => (c.id === C1 ? { ...c, turn_count: 13 } : c)),
  MEETUP_CONV,
  archived(C6, '九月旅行计划', 30),
  archived(C7, '简历修改', 21),
  archived(C8, '读书笔记', 12),
  ...OTHER_CONVS,
].map((c) => ({ ...c, preview: previewOf(TURNS[c.id], c.preview) }));

const asTurn = (t: WireTurn): WireTurn => ({ ...t, raw_reply: t.raw_reply ?? null });

/** A line agentd took: the fake bridge streams its reply on the feed. */
interface SaidLine {
  line_id: string;
  conversation_id: string;
  character_id: string;
}

interface ChatMockHooks {
  /** `server.character`: the character on the desktop. */
  present: () => string;
  /** Starts her reply; the returned stop cancels it and tells whether it cut the reply short. */
  said?: (line: SaidLine) => (() => boolean) | undefined;
}

/** One list's topics with each character's selected one (conversation_settings `active:<character_id>`). */
interface Pool {
  rows: WireConversation[];
  actives: Record<string, string>;
}

const pool = (seed: WireConversation[]): Pool => {
  const rows = seed.map((c) => ({ ...c }));
  return { rows, actives: Object.fromEntries(rows.filter((c) => c.active).map((c) => [c.character_id, c.id])) };
};

/** The latest reply of a conversation, by the run id agentd answered its message with. */
interface Run {
  run_id: string;
  generation: number;
  turn: WireTurn;
  stop: (() => boolean) | undefined;
}

/** The chat routes over their own copy of the rows: writes stay until the bridge that made them goes. */
export function chatRoutes({ present, said }: ChatMockHooks): MockRoute[] {
  const full = pool(ROWS);
  const demos: Record<string, Pool> = { sparse: pool([SPARSE_CONV]), pilot: pool([{ ...SPARSE_CONV, id: PILOT_CONV, title: 'AstrBot', pilot: 'AstrBot' }]), files: pool(FILES_CONVS) };
  // The writes act on the list last shown.
  let current = full;
  const turns: Record<string, WireTurn[]> = Object.fromEntries(Object.entries({ ...TURNS, [PILOT_CONV]: TURNS[SPARSE_CONV.id]!.map((x) => ({ ...x, source: 'pilot' })) }).map(([id, t]) => [id, [...t]]));
  const runs: Record<string, Run> = {};
  const find = (id: string | undefined) => {
    for (const p of [full, ...Object.values(demos)]) {
      const row = p.rows.find((c) => c.id === id);
      if (row) return { p, row };
    }
    return null;
  };
  const shown = (p: Pool, c: WireConversation): WireConversation => ({ ...c, active: p.actives[c.character_id] === c.id });
  const busyFor = (p: Pool, character: string) => p === full && WIRE_CONVERSATIONS_BUSY && character === present();
  let created = 0;
  let lines = 0;
  /** history.py Conversations `_create`: a new topic, selected for its owner. */
  const open = (p: Pool, character: string, title: string): WireConversation => {
    const now = NOW / 1000;
    const row: WireConversation = { id: `c9b8a7f6e5d4c3b2a1f0e9d8c7b6a${(0x5f9 + created++).toString(16)}`, character_id: character, title, pinned: false, archived: false, revision: 1, created_at: now, updated_at: now, turn_count: 0, pilot: null, active: true, preview: '' };
    p.rows.unshift(row);
    p.actives[character] = row.id;
    turns[row.id] = [];
    return row;
  };
  /** The user's line and her reply in `row`, the reply streaming on the feed. */
  const line = (row: WireConversation, text: string, emote?: string) => {
    const n = lines++;
    const line_id = (0x7a1e5c0b9d24 + n).toString(16);
    const started = NOW / 1000 + 60 * n;
    const turn: WireTurn = { id: 1000 + n, event_id: `evt-mock-${n}`, turn_id: `tr-mock-${n}`, source: 'text', character_id: row.character_id, persona_revision: '3', user_text: text, ...(emote ? { emote } : {}), reply: replyText(row.character_id), state: 'completed', started_at: started, ended_at: started + 4 } as unknown as WireTurn;
    const own = (turns[row.id] ??= []);
    own.push(turn);
    Object.assign(row, { turn_count: row.turn_count + 1, updated_at: started + 4, preview: previewOf(own, row.preview) });
    runs[row.id] = { run_id: line_id, generation: 43, turn, stop: said?.({ line_id, conversation_id: row.id, character_id: row.character_id }) };
    return { line_id, conversation_id: row.id, accepted_cursor: `demo-${n + 1}`, generation: 43, trace_id: turn.turn_id, run_id: line_id, runtime: 'codex', side: WIRE_RUNS.some((r) => r.state === 'running' && !/^(bg|semantic)-/.test(r.run_id)) };
  };
  return [
    {
      method: 'GET',
      path: '/conversations',
      handler: ({ query }) => {
        const character = query.get('character') ?? present();
        if (!CHARACTERS.some((c) => c.id === character)) return bad('unknown_character', 404);
        if (hashQuery().get('state') === 'error') return bad('starting', 503);
        const overview = pageAsks('overview', 'state');
        if (overview === 'loading') return never();
        if (overview === 'empty') return ok({ conversations: [], busy: null, character });
        current = demos[hashQuery().get('demo') ?? ''] ?? full;
        // history.py Conversations list(): pinned first, then newest.
        const listed = current.rows.filter((c) => c.character_id === character).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at);
        return ok({ conversations: listed.map((c) => shown(current, c)), busy: busyFor(current, character), character });
      },
    },
    {
      method: 'GET',
      path: '/history',
      handler: ({ query }) => {
        // history.py `find`: every word, newest first, 20 at most.
        const words = (query.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = Object.entries(turns).flatMap(([conversation_id, rows]) =>
          rows
            .filter((t) => t.character_id === query.get('character') && words.every((w) => `${t.user_text} ${t.reply}`.toLowerCase().includes(w)))
            .map((t) => ({ turn_id: t.turn_id, conversation_id, user_text: t.user_text, reply: t.reply, started_at: t.started_at })));
        return ok({ turns: words.length ? hits.sort((a, b) => b.started_at - a.started_at).slice(0, 20) : [] });
      },
    },
    {
      method: 'GET',
      path: '/conversations/:id/turns',
      handler: ({ params }) => (find(params.id) ? ok({ turns: (turns[params.id ?? ''] ?? []).map(asTurn), before: null, running: [] }) : bad('unknown_conversation', 404)),
    },
    {
      method: 'POST',
      path: '/conversations',
      handler: ({ body }) => {
        const b = obj(body);
        const character = 'character_id' in b ? b.character_id : present();
        if (typeof character !== 'string' || !CHARACTERS.some((c) => c.id === character)) return bad('unknown_character', 404);
        if (busyFor(current, character)) return bad('busy', 409);
        return ok(open(current, character, typeof b.title === 'string' ? b.title : '新对话'), 201);
      },
    },
    {
      method: 'PUT',
      path: '/conversations/:id',
      handler: ({ params, body }) => {
        const hit = find(params.id);
        if (!hit) return bad('unknown_conversation', 404);
        const { p, row } = hit;
        const b = obj(body);
        if (busyFor(p, row.character_id) && p.actives[row.character_id] === row.id && b.archived) return bad('busy', 409);
        if (b.expected_version !== row.revision) return bad('version_conflict', 409);
        const patch = Object.fromEntries((['title', 'pinned', 'archived'] as const).filter((k) => k in b).map((k) => [k, b[k]]));
        Object.assign(row, patch, { revision: row.revision + 1 });
        if (b.archived && p.actives[row.character_id] === row.id) open(p, row.character_id, '新对话');
        return ok(shown(p, row));
      },
    },
    {
      method: 'DELETE',
      path: '/conversations/:id',
      handler: ({ params, body }) => {
        const hit = find(params.id);
        if (!hit) return ok({ deleted: true });
        const { p, row } = hit;
        if (busyFor(p, row.character_id)) return bad('busy', 409);
        if (obj(body).expected_version !== row.revision) return bad('version_conflict', 409);
        p.rows.splice(p.rows.indexOf(row), 1);
        delete turns[row.id];
        delete runs[row.id];
        if (p.actives[row.character_id] === row.id) open(p, row.character_id, '新对话');
        return ok({ deleted: true });
      },
    },
    {
      method: 'POST',
      path: '/conversations/:id/activate',
      handler: ({ params, body }) => {
        const hit = find(params.id);
        if (!hit) return bad('unknown_conversation', 404);
        const { p, row } = hit;
        if (busyFor(p, row.character_id)) return bad('busy', 409);
        if (obj(body).expected_version !== row.revision) return bad('version_conflict', 409);
        if (row.archived) return bad('archived', 409);
        p.actives[row.character_id] = row.id;
        row.revision += 1;
        return ok(shown(p, row));
      },
    },
    {
      method: 'POST',
      path: '/conversations/:id/messages',
      handler: ({ params, body }) => {
        const hit = find(params.id);
        if (!hit) return bad('unknown_conversation', 404);
        const { p, row } = hit;
        if (hashQuery().get('demo') === 'sendfail') return bad('no_llm', 503);
        if (row.archived) return bad('archived', 409);
        if (row.character_id !== present()) return ok({ error: 'character_not_present', character_id: row.character_id }, 409);
        if (p.actives[row.character_id] !== row.id) return bad('conversation_not_active', 409);
        const { text, emote } = body as { text: string; emote?: { id: string } };
        return ok(line(row, text, emote?.id), 202);
      },
    },
    {
      method: 'POST',
      path: '/say',
      // turns.py say(): the line goes to the active topic of the character on the desktop, opened when she has none.
      handler: ({ body }) => {
        const who = present();
        const row = full.rows.find((c) => c.id === full.actives[who]) ?? open(full, who, '新对话');
        return ok(line(row, (body as { text: string }).text), 202);
      },
    },
    {
      method: 'POST',
      path: '/conversations/:id/cancel',
      handler: ({ params, body }) => {
        const b = obj(body);
        const hit = find(params.id);
        if (!hit) return bad('unknown_conversation', 404);
        const run = runs[hit.row.id];
        // control_panel.py: a run other than the conversation's latest one is not cancelled.
        if (!run || run.run_id !== b.run_id || run.generation !== b.generation) return ok({ error: 'run_changed', run_id: run?.run_id ?? null, generation: run?.generation ?? null }, 409);
        if (run.stop?.()) {
          Object.assign(run.turn, { state: 'cancelled', reply: '' });
          hit.row.preview = previewOf(turns[hit.row.id], hit.row.preview);
        }
        return ok({ run_id: b.run_id, cancellation_requested: true }, 202);
      },
    },
    { method: 'POST', path: '/chat/prewarm', handler: () => ok({ ready: true }) },
  ];
}

export const routes: MockRoute[] = chatRoutes({ present: () => CHARACTER });
