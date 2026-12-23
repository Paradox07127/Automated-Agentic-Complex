import type { WireFact, WireFactVersion } from '../domain/wire';
import type { MockRoute } from './types';
import { bad, ok } from './respond';
import { WIRE_FACT_VERSIONS } from './fixtures';

// GET /memory/facts/{id}/versions and PUT …/locked, …/quiet over the facts src/mock/memory.ts keeps.

/** Versions per fact; a fact absent here has only its current version. */
const versions: Record<string, WireFactVersion[]> = { ...WIRE_FACT_VERSIONS };
const current = (f: WireFact): WireFactVersion => ({ version: f.version, text: f.text, source: f.source, by: 'user', at: f.recorded_at });
export const versionsOf = (f: WireFact) => versions[f.fact_id] ?? [current(f)];
/** memory.py `_revise` wrote f's new version; `kept` is what versionsOf(f) gave before it. */
export const addVersion = (f: WireFact, kept: WireFactVersion[]) => void (versions[f.fact_id] = [...kept, current(f)]);

const unknown = bad('unknown_fact', 404);

export const factVersionRoutes = (facts: () => WireFact[]): MockRoute[] => [
  {
    method: 'GET',
    path: '/memory/facts/:id/versions',
    handler: ({ params }) => {
      const f = facts().find((x) => x.fact_id === params.id);
      return f ? ok({ versions: versionsOf(f) }) : unknown;
    },
  },
  ...(['locked', 'quiet'] as const).map(
    (mark): MockRoute => ({
      method: 'PUT',
      path: `/memory/facts/:id/${mark}`,
      handler: ({ params, body }) => {
        const f = facts().find((x) => x.fact_id === params.id);
        if (!f) return unknown;
        f[mark] = (body as Record<typeof mark, boolean>)[mark];
        return ok({ [mark]: f[mark] });
      },
    }),
  ),
];
