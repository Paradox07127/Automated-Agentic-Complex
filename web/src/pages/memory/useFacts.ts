import { useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, isConflict, patch, post, put, seg } from '../../bridge/agentd';
import type { MemoryCascadeResponse, MemoryFactAddedResponse, MemoryFactVersionResponse } from '../../bridge/agentd-routes.generated';
import { FACTS_KEY, factsKey, type MemoryView } from '../../data/memory';
import { factWrite, type Fact, type FactCounts, type FactKind, type WireFactVersion } from '../../domain';
import i18next from '../../i18n';
import { errorText } from './errors';

export type WriteResult = { ok: true } | { ok: false; conflict: boolean; message: string };

/** `GET /memory/facts/{id}/versions`, read again whenever the fact gets a new version. */
export const useVersions = (f: Fact) =>
  useQuery({
    queryKey: [...FACTS_KEY, 'versions', f.id, f.version],
    queryFn: async () => (await get<{ versions: WireFactVersion[] }>(`/memory/facts/${seg(f.id)}/versions`)).versions,
  });

/** `GET /memory/facts/{id}/cascade`: the other facts that correcting or deleting f deletes with it, those citing the same observation summary. */
export const readCascade = async (f: Fact) => (await get<MemoryCascadeResponse>(`/memory/facts/${seg(f.id)}/cascade`)).fact_ids;

interface FactsModel {
  facts: Fact[];
  confirm: (f: Fact) => Promise<WriteResult>;
  reject: (f: Fact) => Promise<WriteResult>;
  /** `gone`: the ids readCascade showed; agentd refuses with 409 when it would now delete others. */
  forget: (f: Fact, gone: string[]) => Promise<WriteResult>;
  correct: (f: Fact, text: string) => Promise<WriteResult>;
  /** `locked`: consolidation and her memory tool leave it alone; `quiet` (不再提及): kept, never brought up unasked. */
  mark: (f: Fact, mark: 'locked' | 'quiet', on: boolean) => Promise<WriteResult>;
  /** `reinforced`: agentd already had this text and strengthened it instead of adding a row. */
  add: (text: string, kind: FactKind) => Promise<WriteResult & { reinforced?: boolean }>;
}

/** Writes to `/memory/facts…` with the row's version; the cached row takes the reply, then `GET /memory` is read again. */
export function useFacts(facts: Fact[], owner: string | null): FactsModel {
  const qc = useQueryClient();
  const reread = () => void qc.invalidateQueries({ queryKey: FACTS_KEY });
  const setRow = (id: string, next: (f: Fact) => Fact | null) =>
    qc.setQueryData<MemoryView>(factsKey(owner), (d) => {
      if (!d) return d;
      const rows = d.facts.flatMap((f) => (f.id === id ? (next(f) ?? []) : [f]));
      const counts: FactCounts = { asserted_by_user: 0, confirmed_by_user: 0, observed_context: 0, inferred_hypothesis: 0 };
      for (const row of rows) counts[row.source] += 1;
      return { ...d, facts: rows, counts };
    });

  async function run(write: () => Promise<void>): Promise<WriteResult> {
    try {
      await write();
      reread();
      return { ok: true };
    } catch (e) {
      if (isConflict(e)) reread();
      return { ok: false, conflict: isConflict(e), message: errorText(e) };
    }
  }

  return {
    facts,
    confirm: (f) =>
      run(async () => {
        const r = await post<MemoryFactVersionResponse>(`/memory/facts/${seg(f.id)}/confirm`, factWrite(f));
        setRow(f.id, ({ state: _candidate, ...x }) => ({ ...x, version: r.version, source: 'confirmed_by_user', how: i18next.t('memory:fact.confirmedHow') }));
      }),
    reject: (f) =>
      run(async () => {
        await post(`/memory/facts/${seg(f.id)}/reject`, factWrite(f));
        setRow(f.id, () => null);
      }),
    forget: (f, gone) =>
      run(async () => {
        await del(`/memory/facts/${seg(f.id)}?expected_version=${f.version}&cascade=${gone.map(seg).join(',')}`);
        setRow(f.id, () => null);
      }),
    correct: (f, text) =>
      run(async () => {
        const r = await patch<MemoryFactVersionResponse>(`/memory/facts/${seg(f.id)}`, factWrite(f, text));
        setRow(f.id, (x) => ({ ...x, text, version: r.version }));
      }),
    mark: (f, mark, on) =>
      run(async () => {
        await (mark === 'locked' ? put(`/memory/facts/${seg(f.id)}/locked`, { locked: on }) : put(`/memory/facts/${seg(f.id)}/quiet`, { quiet: on }));
        setRow(f.id, (x) => ({ ...x, [mark]: on }));
      }),
    add: async (text, kind) => {
      let reinforced = false;
      const r = await run(async () => {
        reinforced = (await post<MemoryFactAddedResponse>('/memory/facts', { text, kind, ...(owner ? { owner: `character:${owner}` } : {}) })).reinforced === true;
      });
      return r.ok ? { ...r, reinforced } : r;
    },
  };
}
