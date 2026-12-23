import type { WireEpisode, WireFact } from '../domain/wire';
import { isoWithOffset } from '../domain/units';
import type { MockResponse, MockRoute } from './types';
import { bad, obj, ok } from './respond';
import { CHARACTER, E3 } from './fixtures/ids';
import {
  MINUTE,
  NOW,
  WIRE_ATTENTION_APP,
  WIRE_ATTENTION_DOMAIN,
  WIRE_EPISODES,
  WIRE_FACTS,
  WIRE_MEMORY_RUNS,
  isoAt,
  memoryRunDetail,
  TODAY,
} from './fixtures';
import { addVersion, factVersionRoutes, versionsOf } from './factVersions';
import { factCascadeRoutes } from './factCascade';
import { pageAsks } from '../ui/pageQuery';

// Memory page endpoints in agentd's shapes (server.py, memory.py, history.py, ca/task_understanding*.py). Writes change
// this module's copy, so a demo shows what it just did; a reload starts from the fixtures again.

const NOW_S = NOW / 1000;

/** `GET /episodes/{id}/evidence` (server.py `_episode_evidence`, character kernel): the source items the run read, each as JSON, and its receipt. */
function evidenceOf(e: WireEpisode) {
  const items: Array<Record<string, unknown> & { kind: string }> =
    e.id === E3
      ? [
          { source_id: 'history:turn-301', user: 'HostLink 又断了，帮我看看日志。', assistant: '我先翻一下最近的心跳日志。', verified: false, kind: 'conversation', requires: [] },
          { source_id: 'job:job-hl1', user: '把 HostLink 断线前后的日志整理一份给我', content: { task_id: 'task-hl1', recovered: false, validation: { ok: true } }, verified: true, kind: 'role_task', requires: [] },
        ]
      : [];
  return {
    lines: items.map((item, i) => ({ n: i + 1, tag: item.kind, text: JSON.stringify(item) })),
    run: { backend: 'claude_agent_sdk', model: 'claude-haiku-4-5', attempt: 1, duration_ms: 6400, outcome: 'committed', reasons: [] },
  };
}

let store = WIRE_FACTS.map((f) => ({ ...f }));
const facts = () => store;
const setFacts = (next: WireFact[]) => void (store = next);
/** server.py `_memory_read`: active facts, then candidates, with state on every row. */
const wireFacts = (rows: WireFact[]): WireFact[] => [
  ...rows.filter((f) => f.state !== 'candidate'),
  ...rows.filter((f) => f.state === 'candidate'),
];
let saved: boolean | null = null;
export const paused = () => saved ?? pageAsks('memory', 'demo') === 'paused';
/** `read`'s answer, or what the memory page's `state=` asks for: none, or `empty`. */
export const asAsked = (empty: object, read: () => MockResponse): MockResponse | Promise<never> => {
  const state = pageAsks('memory', 'state');
  return state === 'loading' ? new Promise<never>(() => {}) : state === 'empty' ? ok(empty) : read();
};
let newIds = 0;
/** The user was away while the full test run went (the fixture's 12:00–13:10 afk span). */
const AWAY_EPISODE: WireEpisode = { id: Math.max(...WIRE_EPISODES.map((e) => e.id)) + 1, start: isoAt(12, 10), end: isoAt(13, 5), title: '终端跑完整测试', apps: ['Terminal'] } as unknown as WireEpisode;
/** The rest of a v2 row of episodes.py `day()`, for fields the fixtures leave out. */
const EPISODE_ROW = { hosts: [], edited: false, outcome: 'committed' };
const presenceOf = (e: WireEpisode) => (e === AWAY_EPISODE ? 'away' : e.start > AWAY_EPISODE.start ? 'unknown' : 'present');
const episodes: WireEpisode[] = [...WIRE_EPISODES, AWAY_EPISODE]
  .sort((a, b) => a.start.localeCompare(b.start))
  .map((e) => ({ ...EPISODE_ROW, ...e, description: `${e.title}（${(e.apps ?? []).join('、')}）`, presence: presenceOf(e) }));
const hypotheses = [
  {
    id: 'hyp-7c1e2a9b4d6f4e0a8b3c5d7e9f1a2b3c',
    revision: 1,
    state: 'active',
    created_at: NOW_S - 600,
    expires_at: NOW_S + 3000,
    task: '在修 HostLink 断线重连', goal: '角色断线后自动恢复',
    next_step: '跑 swift test 看心跳用例',
    status: 'working', confidence: 0.6, evidence: [], authority: 'inferred_hypothesis', character_id: CHARACTER, conversation_id: null,
    consent_epoch: 1, source: 'activity_summary', producer: 'character_semantic', source_refs: [], semantic_run_id: 'semantic-fixture',
  },
];

/** memory.py `_records`: no owner reads every fact, `shared` the ones private to nobody, a character id hers. */
const ownedBy = (owner: string | null) => facts().filter((f) => owner === null || f.owner === (owner === 'shared' ? null : owner.replace(/^character:/, '')));

const counts = (rows: WireFact[]) => {
  const out: Record<string, number> = { asserted_by_user: 0, confirmed_by_user: 0, observed_context: 0, inferred_hypothesis: 0 };
  for (const f of rows) out[f.source] = (out[f.source] ?? 0) + 1;
  return out;
};

/** memory.py `_revise`: version check, then the new version (touched by the user, so observed and inferred become confirmed). */
function revise(id: string | undefined, body: unknown, newText?: string): MockResponse {
  const b = obj(body);
  const f = facts().find((x) => x.fact_id === id);
  if (!f) return bad('unknown_fact', 404);
  if (f.version !== b.expected_version) return bad('version_conflict', 409, { current_version: f.version });
  const kept = versionsOf(f);
  const touched = newText === undefined || f.source === 'observed_context' || f.source === 'inferred_hypothesis';
  Object.assign(f, { version: f.version + 1, state: 'active', recorded_at: NOW_S, ...(touched ? { source: 'confirmed_by_user' } : {}), ...(newText !== undefined ? { text: newText } : {}) });
  addVersion(f, kept);
  return ok({ version: f.version });
}

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/memory',
    handler: ({ query }) =>
      asAsked({ paused: false, facts: [], counts: counts([]) }, () => {
        if (pageAsks('memory', 'state') === 'error') return bad('no_memory', 503);
        const rows = ownedBy(query.get('owner'));
        return ok({ paused: paused(), facts: wireFacts(rows), counts: counts(rows) });
      }),
  },
  {
    method: 'PUT',
    path: '/memory/paused',
    handler: ({ body }) => {
      saved = (body as { paused: boolean }).paused;
      return ok({ paused: saved });
    },
  },
  {
    method: 'POST',
    path: '/memory/facts',
    handler: ({ body }) => {
      const { text: t, kind = 'fact' } = body as { text: string; kind?: WireFact['kind'] };
      const same = facts().find((f) => f.text === t);
      if (same) return ok({ fact_id: same.fact_id, reinforced: true });
      newIds += 1;
      const fact_id = `f0new${String(newIds).padStart(27, '0')}`;
      const source = kind === 'name' || kind === 'birthday' ? 'confirmed_by_user' : 'asserted_by_user';
      setFacts([{ fact_id, version: 1, owner: null, kind, text: t, source, state: 'active', evidence: [], recorded_at: NOW_S, last_used_at: null, score: 0, locked: false, quiet: false, uses_today: 0, last_injected_at: null, last_mentioned_at: null, recent_uses: [], stale: false, occurred_at: null }, ...facts()]);
      return ok({ fact_id }, 201);
    },
  },
  { method: 'POST', path: '/memory/facts/:id/confirm', handler: ({ params, body }) => revise(params.id, body) },
  ...factCascadeRoutes(facts, setFacts),
  ...factVersionRoutes(facts),
  {
    method: 'POST', path: '/memory/facts/:id/reject',
    handler: ({ params, body }) => {
      const v = obj(body).expected_version, f = facts().find((x) => x.fact_id === params.id && x.state === 'candidate');
      if (!f) return bad('unknown_fact', 404);
      if (f.version !== v) return bad('version_conflict', 409, { current_version: f.version });
      setFacts(facts().filter((x) => x !== f));
      return ok({ rejected: true });
    },
  },
  {
    method: 'PATCH',
    path: '/memory/facts/:id',
    handler: ({ params, body }) => {
      return revise(params.id, body, (body as { text: string }).text);
    },
  },
  {
    method: 'DELETE',
    path: '/memory',
    handler: ({ query }) => {
      const scope = query.get('scope');
      const owner = scope === 'character_facts' ? `character:${query.get('character')}` : query.get('owner');
      // memory.py `clear`: owner as in GET /memory; the count is facts, not their versions.
      const gone = scope === 'history' ? [] : ownedBy(owner).filter((f) => scope === 'all' || (f.kind !== 'name' && f.kind !== 'birthday'));
      setFacts(facts().filter((f) => !gone.includes(f)));
      return ok({ facts_deleted: gone.length });
    },
  },
  {
    method: 'GET',
    path: '/memory/runs',
    handler: ({ query }) => asAsked({ runs: [], paused: null }, () => ok({ runs: WIRE_MEMORY_RUNS.slice(0, Number(query.get('limit') ?? '50')), paused: null })),
  },
  {
    method: 'GET',
    path: '/memory/runs/:id',
    handler: ({ params }) => {
      const run = memoryRunDetail(params.id ?? '');
      return run ? ok(run) : bad('unknown_memory_run', 404);
    },
  },
  {
    method: 'GET',
    path: '/episodes',
    handler: ({ query }) => {
      const date = query.get('date') ?? TODAY;
      const today = date === TODAY;
      return ok({ date, enabled: true, episodes: today ? episodes : [] });
    },
  },
  {
    method: 'DELETE',
    path: '/episodes/:id',
    handler: ({ params }) => {
      const i = episodes.findIndex((x) => String(x.id) === params.id);
      if (i < 0) return bad('unknown_episode', 404);
      episodes.splice(i, 1);
      // server.py `_forget_derived`: the facts this episode is evidence of go with it.
      const before = facts().length;
      setFacts(facts().filter((f) => !f.evidence.some((ref) => ref.startsWith(`episode:${params.id}@`))));
      return ok({ deleted: 1, facts: before - facts().length });
    },
  },
  {
    method: 'GET',
    path: '/episodes/:id/evidence',
    handler: ({ params }) => {
      const e = episodes.find((x) => String(x.id) === params.id);
      return e ? ok(evidenceOf(e)) : bad('unknown_episode', 404);
    },
  },
  {
    method: 'GET',
    path: '/attention/summary',
    handler: ({ query }) => ok(query.get('by') === 'domain' ? WIRE_ATTENTION_DOMAIN : WIRE_ATTENTION_APP),
  },
  {
    method: 'GET',
    path: '/task-understanding',
    handler: () =>
      ok({ available: true, reason: null, character_id: CHARACTER, consent_epoch: 1, version: 'tu-1', hypotheses: hypotheses.filter((h) => h.state === 'active'),
        segments: [], authority: 'inferred_hypothesis', not_user_authorization: true, task_corrections: {}, uncertainties: [] }),
  },
  {
    method: 'POST',
    path: '/task-understanding/:id/correct',
    handler: ({ params, body }) => {
      const b = obj(body);
      const h = hypotheses.find((x) => x.id === params.id && x.state === 'active');
      if (!h || h.revision !== b.revision) return bad('task_hypothesis_changed', 409);
      Object.assign(h, { revision: h.revision + 1, state: b.action === 'reject' ? 'rejected' : 'corrected' });
      return ok(h);
    },
  },
  {
    method: 'PUT',
    path: '/context/activity',
    handler: ({ body }) => {
      const b = body as { activity: string | null; minutes: number };
      return ok({ activity: b.activity, until: b.activity === null ? null : isoWithOffset(NOW + b.minutes * MINUTE), focus_id: null });
    },
  },
  {
    method: 'DELETE',
    path: '/context/items/:type',
    handler: ({ params }) => ok({ type: params.type, cleared: true }),
  },
];
