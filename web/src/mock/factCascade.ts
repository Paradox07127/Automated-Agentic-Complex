import type { WireFact } from '../domain/wire';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

// GET /memory/facts/{id}/cascade, DELETE /memory/facts/{id}, and the check PATCH makes, over the facts src/mock/memory.ts keeps.

const episode = (ref: string) => (ref.startsWith('episode:') ? ref.split('@')[0] : null);

/** memory.py `tombstoned`: the other facts citing one of f's episodes, by id. */
const cascadeOf = (facts: WireFact[], f: WireFact) =>
  facts
    .filter((x) => x !== f && x.evidence.some((r) => episode(r) != null && f.evidence.map(episode).includes(episode(r))))
    .sort((a, b) => (a.fact_id < b.fact_id ? -1 : 1));

// PATCH keeps the cascade, so a demo can correct each; DELETE takes it.
export const factCascadeRoutes = (facts: () => WireFact[], setFacts: (next: WireFact[]) => void): MockRoute[] => [
  {
    method: 'GET',
    path: '/memory/facts/:id/cascade',
    handler: ({ params }) => {
      const f = facts().find((x) => x.fact_id === params.id);
      return f ? ok({ fact_ids: cascadeOf(facts(), f).map((x) => x.fact_id) }) : bad('unknown_fact', 404);
    },
  },
  {
    method: 'DELETE',
    path: '/memory/facts/:id',
    handler: ({ params, query }) => {
      const f = facts().find((x) => x.fact_id === params.id);
      if (!f) return bad('unknown_fact', 404);
      if (f.version !== Number(query.get('expected_version'))) return bad('version_conflict', 409, { current_version: f.version });
      const gone = cascadeOf(facts(), f).map((x) => x.fact_id);
      // The client sends the cascade it previewed.
      if ([...new Set((query.get('cascade') ?? '').split(',').filter(Boolean))].sort().join() !== gone.join()) return bad('cascade_changed', 409, { fact_ids: gone });
      setFacts(facts().filter((x) => x !== f && !gone.includes(x.fact_id)));
      return ok({ deleted: true });
    },
  },
];
