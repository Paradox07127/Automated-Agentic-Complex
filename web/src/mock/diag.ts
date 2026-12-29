// Diag page endpoints in agentd's shapes. `state=error` / `state=empty` in the page URL pick the failure and empty demos.
import type { TurnResult, WireTraceTurn, WireUsage } from '../domain';
import { isoToMs, isoWithOffset } from '../domain/units';
import type { WireDiagState } from '../domain/wire';
import { C1, C2, C3, CHARACTER, S_5E10, S_9A41, S_D0C2 } from './fixtures/ids';
import { C1_TURNS } from './fixtures/chatDemo';
import type { CapabilitiesResponse, DesktopPresenceResponse, DiagMoodResponse, TraceTurnResponse } from '../bridge/agentd-routes.generated';
import { DEFAULT_PLUGINS } from '../shell/plugins';
import {
  at,
  DAY,
  isoAt,
  NOW,
  seeded,
  TURN_DOTS,
  WIRE_DIAG_BUDGET,
  WIRE_DIAG_CONNECTIONS,
  WIRE_DIAG_GATE,
  WIRE_DIAG_HOOKS,
  WIRE_DIAG_TURN,
  WIRE_OBSERVATION,
} from './fixtures';
import type { MockRoute } from './types';
import { ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

const stamp = <T extends object>(block: T, at: string) => ({ ...block, updated_at: at });

const use = (calls: number, input: number, cache: number, out: number, cost = 0, unpriced = 0): WireUsage => ({
  calls,
  input_tokens: input,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: cache,
  output_tokens: out,
  cost_usd: cost,
  unpriced,
  incomplete: 0,
  failed: 0,
  cancelled: 0,
  local: 0,
  usage_missing: 0,
  pricing_unverified: 0,
  estimated_usd: 0,
});

const BY_CHANNEL: Record<string, WireUsage> = {
  anthropic_api: use(160, 92_000, 400_000, 48_000, 0.4),
  chatgpt_subscription: use(12, 60_000, 90_000, 10_000, 0, 12),
  deepseek_api: use(42, 30_000, 8000, 4000, 0.02),
};

/** `GET /diag/state`: the 15 blocks of server.py `diag_state`. */
export const DIAG_STATE: WireDiagState = {
  hooks: stamp(WIRE_DIAG_HOOKS, isoAt(14, 29)),
  turn: stamp(WIRE_DIAG_TURN, WIRE_DIAG_TURN.updated_at!),
  mouth_voice: stamp(
    { mouth: 'busy' as const, voice: 'synthesizing', muted: false, avatar_visible: true, character_voice: true, speech_failed: { speech_id: 'sp-tr7', reason: 'unreachable', at: isoAt(14, 31, 5) } },
    isoAt(14, 32, 5),
  ),
  gate: stamp(WIRE_DIAG_GATE, WIRE_DIAG_GATE.updated_at!),
  observation: stamp(
    {
      ...WIRE_OBSERVATION,
      policy_epoch: 3,
      pending: [{ request_id: 'b1c2d3e4f5a6', window_id: 4211, mode: 'text', reason: null, waited_ms: 12_000 }],
      recent: [
        { request_id: 'a1a1a1a1a1a1', mode: 'text', state: 'ready', reason: null, at: isoAt(14, 31, 40) },
        { request_id: 'a2a2a2a2a2a2', mode: 'image', state: 'ready', reason: null, at: isoAt(14, 29, 12) },
        { request_id: 'a3a3a3a3a3a3', mode: 'text', state: 'failed', reason: 'timeout', at: isoAt(14, 24, 3) },
        { request_id: 'a4a4a4a4a4a4', mode: 'ocr', state: 'ready', reason: null, at: isoAt(14, 20, 50) },
        { request_id: 'a5a5a5a5a5a5', mode: 'image', state: 'declined', reason: 'blacklisted', at: isoAt(14, 18, 5) },
      ],
    },
    isoAt(14, 31, 58),
  ),
  body: stamp({ activity: 'relax', mood: 'low' }, isoAt(14, 22)),
  sessions: stamp(
    {
      sessions: [
        { display_session: S_5E10, effective_state: 'running_tool', observed_at: isoAt(14, 32), stale: false },
        { display_session: S_9A41, effective_state: 'idle', observed_at: isoAt(14, 10), stale: false },
        { display_session: S_D0C2, effective_state: 'stale', observed_at: isoAt(12, 2), stale: true },
      ],
    },
    isoAt(14, 32),
  ),
  budget: stamp({ ...WIRE_DIAG_BUDGET, model: { ...WIRE_DIAG_BUDGET.model!, by_channel: BY_CHANNEL } }, WIRE_DIAG_BUDGET.updated_at!),
  connections: stamp(WIRE_DIAG_CONNECTIONS, isoAt(14, 31)),
  // server.py `_diag_context`: `sources` is always present.
  context: stamp(
    {
      items: [{ type: 'window_text', observation_id: null, at: isoAt(14, 31, 40), expires_at: isoAt(14, 36, 40), expired: false }],
      window: { app: 'Terminal', title: { len: 18, head: 'demo-ap' } },
      activity: { activity: 'coding', why: 'app', corrected: false, until: null },
      rejected: null,
      sources: { screenshots: 'connected', window_text: 'connected' },
    },
    isoAt(14, 31, 58),
  ),
  behavior: stamp({
    running: [{ behavior_id: 'bh-1', type: 'sit', target: null, since: isoAt(14, 2) }],
    switches: { stay_in_place: false, sit_window_top: true, lean_on_edges: true, bust_framing: false, window_push: false, hold_free_walks: false, weapon_hidden: false },
    last_receipt: { behavior_id: 'bh-1', phase: 'running', reason: null, detail: null, at: isoAt(14, 2) },
    capability_character: CHARACTER,
    capabilities: { sit: true, idle: true, observe: true, short_walk: false },
    unsupported: { short_walk: 840 },
    body_state: { rev: 12, holder: 'agent', blocks: [], floor_seat: true, window_tops: { usable: 1, total: 2 } },
  }, isoAt(14, 2)),
  interaction: stamp({ name: 'balanced', day: { thought: 30, comment: 15, back: 10, stuck: 5 }, need_rate: 1, focus_walk_probability: 0.5 }, isoAt(13, 20)),
  rituals: stamp({ pending: ['birthday'], today: [{ kind: 'morning', line_id: 'line-morning', at: isoAt(9, 2) }] }, isoAt(9, 2)),
  stages: stamp({ window_s: 3600, nodes: { ctx: { p50_ms: 38, n: 6 }, model: { p50_ms: 3120, n: 6 }, tts: { p50_ms: 640, n: 5 }, play: { p50_ms: 2400, n: 5 } } }, isoAt(14, 31, 58)),
};

/** `GET /capabilities`: the voice is degraded (TTS unreachable); screenshots sharing is off, which is not a problem. */
export const CAPABILITIES: CapabilitiesResponse = {
  plugins: DEFAULT_PLUGINS,
  items: {
    generation: { state: 'ready', reason: null },
    mouth: { state: 'ready', reason: null },
    voice: { state: 'degraded', reason: 'unreachable' },
    personal_agent: { state: 'configured', reason: null },
    share_screen_text: { state: 'configured', reason: null },
    share_screenshots: { state: 'unavailable', reason: 'off' },
    share_background_screenshots: { state: 'unavailable', reason: 'off' },
    share_typed_text: { state: 'unavailable', reason: 'off' },
    share_agent_sessions: { state: 'configured', reason: null },
  },
  voice_slow: false,
  at: isoAt(14, 32),
};

const WIRE_RESULT: Record<TurnResult, string> = { ok: 'completed', failed: 'failed', interrupted: 'interrupted', skipped: 'blocked', running: 'open', unknown: 'unknown' };
const SOURCE: Record<string, string> = { 对话: 'text', 语音: 'voice', 主动发言: 'proactive', 观察摘要: 'proactive', 角色运行: 'text' };
const sourceOf = (label: string) => SOURCE[label.split(' · ')[0] ?? label] ?? 'text';
/** Input heads (trace_format.py HEAD_MAX = 8 characters) and lengths of the fixture turns; C1's come from its turns' text. */
const HEAD: Record<string, [string, number]> = {
  tr0: ['顺便查下这个文件', 22],
  tr1: ['这段为什么慢', 6],
  tr6: ['停一下', 3],
  tr4: ['周报再改一版', 9],
  ...Object.fromEntries(C1_TURNS.filter((t) => t.user_text).map((t) => [t.turn_id, [[...t.user_text].slice(0, 8).join(''), [...t.user_text].length]])),
};

const C1_IDS = new Set(C1_TURNS.map((t) => t.turn_id));
function ownerOf(id: string, label: string, t: number): string | null {
  if (C1_IDS.has(id)) return C1;
  if (!['对话', '语音'].includes(label.split(' · ')[0] ?? label) || t < at(9, 0)) return null;
  return t >= at(14, 14) ? C1 : t >= at(10, 0) && t <= at(11, 40) ? C2 : t < at(10, 0) ? C3 : null;
}

const row = (id: string, label: string, started_at: number, result: TurnResult, duration_ms: number): WireTraceTurn => {
  const head = HEAD[id];
  return {
    trace_id: id,
    turn_id: id,
    source: sourceOf(label),
    head: head?.[0] ?? null,
    len: head?.[1] ?? null,
    producers: ['agentd'],
    provider: 'openai', account_label: 'codex_login', model: 'gpt-5.5', error_code: result === 'failed' ? 'model_error' : null,
    started_at: isoWithOffset(started_at),
    result: WIRE_RESULT[result],
    turn_state: result === 'ok' ? 'completed' : result === 'failed' || result === 'interrupted' ? result : null,
    turn_outcome: null,
    duration_ms,
    conversation_id: ownerOf(id, label, started_at),
  };
};

/** 7 days of dots (same generator family as TURN_DOTS). */
const WEEK: WireTraceTurn[] = (() => {
  const rnd = seeded(5);
  const out: WireTraceTurn[] = [];
  for (let i = 0; i < 640; i++) {
    const t = NOW - 7 * DAY + Math.round(rnd() * 7 * DAY);
    const r = rnd();
    const result: TurnResult = r < 0.05 ? 'failed' : r < 0.08 ? 'interrupted' : r < 0.2 ? 'skipped' : 'ok';
    out.push(row(`w${i}`, '对话', t, result, Math.round(10 ** (2.3 + rnd() * 2.2))));
  }
  return out;
})();

/** `/trace/turns` rows, newest first: the fixture turns, the rest of the last 24 h, then the week. */
export const TRACE_TURNS: WireTraceTurn[] = [
  ...TURN_DOTS.map((d) => row(d.id, d.source, d.started_at, d.result, d.duration_ms)),
  ...WEEK.filter((w) => isoToMs(w.started_at) < NOW - DAY),
].sort((a, b) => isoToMs(b.started_at) - isoToMs(a.started_at));

type TraceEvent = TraceTurnResponse['events'][number];

const event = (event_id: string, trace_id: string, turn_id: string | null, kind: string, at: number, attrs: Record<string, unknown>, status = 'ok'): TraceEvent => ({
  v: 1,
  event_id,
  trace_id,
  turn_id,
  turn_generation: null,
  span_id: event_id.padEnd(16, '0').slice(0, 16),
  parent_span_id: null,
  causation_id: null,
  producer: 'agentd',
  producer_epoch: 1,
  seq: 1,
  kind,
  status,
  t_wall: isoWithOffset(at),
  t_mono_ms: at,
  attrs,
});

const ev = (r: WireTraceTurn, i: number, kind: string, at: number, attrs: Record<string, unknown> = {}, status = 'ok', duration_ms?: number): TraceEvent => ({
  ...event(`${r.trace_id}-e${i}`, r.trace_id, r.turn_id, kind, at, attrs, status),
  span_id: `${r.trace_id}-s${i}`.padEnd(16, '0').slice(0, 16),
  seq: i + 1,
  ...(duration_ms != null ? { duration_ms } : {}),
});

/** The tool calls of tr4; `args` as tracing.py `_trace_tool` keeps it: JSON, cut to 200 characters. `by` answered without a card. */
const TOOL_CALLS: Array<{ tool: string; args: string; by?: string }> = [
  { tool: 'Read', args: '{"file_path": "/Users/demo/Documents/周报/2026-W44 周报.md"}', by: 'setting' },
  { tool: 'Bash', args: `{"command": "python3 scripts/weekly_stats.py --from 2026-10-26 --to 2026-11-01 --repo ~/Projects/demo-app --out ~/Documents/周报/提交统计.csv", "description": "${'按仓库统计本周提交数并写入表格，'.repeat(6)}"}`.slice(0, 200) },
];

/** One turn's events as trace_store.py records them, shaped by its result. */
function eventsOf(r: WireTraceTurn, withText: boolean): TraceEvent[] {
  const t0 = isoToMs(r.started_at);
  const d = r.duration_ms;
  const at = (f: number) => t0 + Math.round(d * f);
  const text = r.head != null ? { text: { len: r.len, head: r.head } } : { text: null };
  const calls = r.trace_id === 'tr4' ? TOOL_CALLS : [];
  const out: Array<[string, number, Record<string, unknown>?, string?, number?]> = [['input.received', t0, { source: r.source, ...text }]];
  if (r.result === 'blocked') out.push(['gate.decided', at(1), { kind: 'proactive', level: 'low', speak: false, reason: 'said' }, 'blocked']);
  else {
    out.push(['context.assembled', at(0.05), { items: [] }], ['model.started', at(0.12), { model: 'claude-sonnet-4-5', call: 'character_agent', kernel: 'claude' }]);
    if (r.result === 'failed') out.push(['model.finished', at(1), { model: 'claude-sonnet-4-5', input_tokens: 0, output_tokens: 0, stop_reason: 'timeout' }, 'failed', d - Math.round(d * 0.12)]);
    else if (r.result !== 'open') {
      out.push(
        ['model.first_token', at(0.4)],
        ...calls.flatMap(({ tool, args, by }, i): typeof out => {
          const call = { tool, call_id: `call-${i}` };
          return [
            ['tool.started', at(0.41 + i * 0.05), { ...call, args: { len: args.length, head: args.slice(0, 8) } }],
            ...(by ? [['approval.decided', at(0.42 + i * 0.05), { request_id: `auto-${i}`, kernel: 'claude', tool, decision: 'allow', by }, 'ok', 0] as (typeof out)[number]] : []),
            ['tool.settled', at(0.44 + i * 0.05), { ...call, outcome: 'completed', error_code: null }, 'ok', at(0.44) - at(0.41)],
          ];
        }),
        ['model.finished', at(0.6), { model: 'claude-sonnet-4-5', input_tokens: 4200, output_tokens: 180, stop_reason: 'end_turn' }, 'ok', at(0.6) - at(0.12)],
        ['line.parsed', at(0.62), { line_id: r.turn_id, intents: [] }],
        ['speech.requested', at(0.65), { speech_id: `sp-${r.trace_id}`, line_id: r.turn_id }],
        ['speech.first_audio', at(0.72), { speech_id: `sp-${r.trace_id}` }],
        ['playback.started', at(0.75), { speech_id: `sp-${r.trace_id}` }],
      );
      if (r.result === 'interrupted')
        out.push(
          ['cancel.requested', at(0.95), { by: 'ptt', target: 'speech' }],
          ['playback.interrupted', at(1), { speech_id: `sp-${r.trace_id}`, reason: 'barge_in', planned_ms: 1800 }, 'cancelled'],
        );
      else out.push(['playback.ended', at(1), { speech_id: `sp-${r.trace_id}` }, 'ok', at(1) - at(0.75)]);
    } else out.push(['model.first_token', at(1)]);
  }
  return out.map(([kind, t, attrs, status, dur], i) => {
    const e = ev(r, i, kind, t, attrs, status, dur);
    if (withText && kind === 'tool.started') return { ...e, text: { args: calls[Number(String(attrs?.call_id).slice(5))]!.args } };
    return withText && kind === 'input.received' && r.head ? { ...e, text: { text: r.head } } : e;
  });
}

/** Decision events of the turns, newest first. */
export const DECISIONS: TraceEvent[] = [
  event('d1', 'tr2', 'tr2', 'gate.decided', NOW - 68_000, { kind: 'proactive', level: 'low', speak: false, reason: 'said' }, 'blocked'),
  event('d3', 'tr4', null, 'approval.decided', at(14, 26, 32), { request_id: 'rq-4', tool: 'Bash', decision: 'allow', by: 'card' }),
  event('d2', 'tr4', null, 'approval.opened', at(14, 26, 30), { request_id: 'rq-4', tool: 'Bash' }),
  event('d4', 'bh-tick', null, 'behavior.ticked', NOW - 1_810_000, { chosen: 'fidget', reason: null }),
  event('d5', 'ap-2', null, 'approval.opened', NOW - 420_000, { request_id: 'ap-2', tool: 'Bash' }),
  event('d6', 'ap-1', null, 'approval.decided', NOW - 1_500_000, { request_id: 'ap-1', tool: 'Edit', decision: 'allow', by: 'card' }),
  event('d7', 'ap-1', null, 'approval.opened', NOW - 1_520_000, { request_id: 'ap-1', tool: 'Edit' }),
  event('d8', 'rq-3', null, 'approval.opened', NOW - 2_400_000, { request_id: 'rq-3' }),
];

/** `GET /trace/turns/{id}`: the turn's events plus the decisions on its trace, in time order; null for an unknown trace. */
function turnEvents(id: string, withText = false): TraceTurnResponse | null {
  const r = TRACE_TURNS.find((x) => x.trace_id === id);
  const events = [...(r ? eventsOf(r, withText) : []), ...DECISIONS.filter((e) => e.trace_id === id)].sort((a, b) => isoToMs(a.t_wall) - isoToMs(b.t_wall));
  if (events.length === 0) return null;
  return { trace_id: id, events, skew_ms: { 'agentd/1': 0 }, used: C1_TURNS.find((t) => t.turn_id === r?.turn_id)?.used ?? [] };
}

/** `GET /diag/mood`: a pat and a kind word after a failed task. */
const MOOD: DiagMoodResponse = {
  on: true,
  word: 'pleased',
  numbers: { x: 0.09, y: 0.04 },
  changes: [
    { at: isoAt(14, 21), before: 'normal', after: 'pleased', group: 'talk', x: 0.11, y: 0.06 },
    { at: isoAt(14, 6), before: 'down', after: 'normal', group: 'touch', x: 0.01, y: -0.02 },
    { at: isoAt(13, 48), before: 'normal', after: 'down', group: 'task', x: -0.1, y: 0.01 },
    { at: isoAt(11, 30), before: 'lively', after: 'normal', group: null, x: 0.02, y: 0.11 },
  ],
  unseen: { moods: ['low', 'lazy'], acts: ['guard'], lines: ['break', 'repeat'] },
};

const OFFLINE = { status: 0, body: null, error: { code: 'offline' } };

const PRESENCE: DesktopPresenceResponse = {
  sampled_at: NOW / 1000,
  role: { state: 'idle', tool: null, run_id: null, since: null, background: [], failed: [], body: { activity: 'sit', mood: 'normal', mood_why: null } },
  agents: [], tasks: [], sessions: [],
  pending: { questions: [], approvals: [], questions_more: 0, approvals_more: 0, reminders: [], waiting: 0 },
  agent: { state: 'idle', since: null }, focus: null, dailies: [], voice: { muted: false },
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/desktop/presence', handler: () => (hashQuery().get('state') === 'error' ? OFFLINE : ok(PRESENCE)) },
  {
    method: 'GET',
    path: '/diag/state',
    handler: () => (hashQuery().get('state') === 'error' ? OFFLINE : ok({ ...DIAG_STATE, body: { ...DIAG_STATE.body, mood: hashQuery().get('mood') ?? DIAG_STATE.body.mood } })),
  },
  { method: 'GET', path: '/diag/mood', handler: () => ok(MOOD) },
  {
    method: 'GET',
    path: '/trace/turns',
    handler: ({ query }) => {
      const since = query.get('since');
      const limit = Number(query.get('limit') ?? 50);
      const turnIds = query.getAll('turn_id');
      const traceId = query.get('trace_id');
      if (hashQuery().get('state') === 'error') return OFFLINE;
      const from = since != null ? isoToMs(since) : -Infinity;
      return ok({ turns: TRACE_TURNS.filter((r) => isoToMs(r.started_at) >= from && (turnIds.length === 0 || turnIds.includes(r.turn_id)) && (traceId == null || r.trace_id === traceId)).slice(0, limit) });
    },
  },
  {
    method: 'GET',
    path: '/trace/turns/:id',
    handler: ({ params, query }) => {
      const body = turnEvents(params.id ?? '', query.get('with_text') === '1');
      return body ? ok(body) : { status: 404, body: { error: 'unknown_trace' } };
    },
  },
];
