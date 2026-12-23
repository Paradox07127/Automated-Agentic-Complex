import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, get, isConflict, patch, post, put, seg } from '../../bridge/agentd';
import type { MemoryFactAddedResponse, MemoryFactVersionResponse } from '../../bridge/agentd-routes.generated';
import { FACTS_KEY, factsKey, type MemoryView } from '../../data/memory';
import { factWrite, type Fact, type FactKind, type WireFactVersion } from '../../domain';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { errorText } from '../../features/error/recordError';
import { factText, isCandidate } from './model';

export const useVersions = (f: Fact) =>
  useQuery({
    queryKey: [...FACTS_KEY, 'versions', f.id, f.version],
    queryFn: async () => (await get<{ versions: WireFactVersion[] }>(`/memory/facts/${seg(f.id)}/versions`)).versions,
  });

/** `toast.failed.*`: what a failed write could not do. */
type FailVerb = 'remember' | 'correct' | 'ignore' | 'delete' | 'lock' | 'unlock' | 'quiet' | 'unquiet' | 'save';

/** Writes to `/memory/facts…` with the row's version. The cached row takes the reply until `GET /memory` is read again. Each says
 *  in a toast how it went and resolves true when agentd took it. */
export function useWrites(owner: string | null) {
  const qc = useQueryClient();
  const { t } = useTranslation('memory');
  const reread = () => void qc.invalidateQueries({ queryKey: FACTS_KEY });
  const setRow = (id: string, next: (f: Fact) => Fact | null) =>
    qc.setQueryData<MemoryView>(factsKey(owner), (d) => d && { ...d, facts: d.facts.flatMap((f) => (f.id === id ? (next(f) ?? []) : [f])) });

  /** `write` resolves to what the toast says once it is done. */
  async function run(verb: FailVerb, write: () => Promise<string>): Promise<boolean> {
    try {
      toast(await write());
      reread();
      return true;
    } catch (e) {
      const conflict = isConflict(e);
      if (conflict) reread();
      toast(t(`toast.failed.${verb}`, { reason: conflict ? t('toast.conflict') : errorText(e) }), { severity: conflict ? 'warning' : 'danger' });
      return false;
    }
  }

  return {
    confirm: (f: Fact) =>
      run('remember', async () => {
        const r = await post<MemoryFactVersionResponse>(`/memory/facts/${seg(f.id)}/confirm`, factWrite(f));
        setRow(f.id, ({ state: _candidate, ...x }) => ({ ...x, version: r.version, source: 'confirmed_by_user', how: i18next.t('memory:fact.confirmedHow') }));
        return t('toast.remembered', { text: f.text });
      }),
    reject: (f: Fact) =>
      run('ignore', async () => {
        await post(`/memory/facts/${seg(f.id)}/reject`, factWrite(f));
        setRow(f.id, () => null);
        return t('toast.ignored', { text: f.text });
      }),
    /** `gone`: the ids the card showed; agentd refuses with 409 when it would now delete others. */
    forget: (f: Fact, gone: string[]) =>
      run('delete', async () => {
        await del(`/memory/facts/${seg(f.id)}?expected_version=${f.version}&cascade=${gone.map(seg).join(',')}`);
        setRow(f.id, () => null);
        return t('toast.deleted', { text: factText(f) });
      }),
    correct: (f: Fact, text: string) =>
      run('correct', async () => {
        const r = await patch<MemoryFactVersionResponse>(`/memory/facts/${seg(f.id)}`, factWrite(f, text));
        setRow(f.id, (x) => ({ ...x, text, version: r.version }));
        return isCandidate(f) ? t('toast.rememberedEdited', { text }) : t('toast.updated');
      }),
    /** `locked`: consolidation and her memory tool leave it alone; `quiet` (不再提及): kept, never brought up unasked. */
    mark: (f: Fact, mark: 'locked' | 'quiet', on: boolean) => {
      const verb = mark === 'locked' ? (on ? 'lock' : 'unlock') : on ? 'quiet' : 'unquiet';
      return run(verb, async () => {
        await (mark === 'locked' ? put(`/memory/facts/${seg(f.id)}/locked`, { locked: on }) : put(`/memory/facts/${seg(f.id)}/quiet`, { quiet: on }));
        setRow(f.id, (x) => ({ ...x, [mark]: on }));
        return t(({ lock: 'toast.locked', unlock: 'toast.unlocked', quiet: 'toast.quieted', unquiet: 'toast.unquieted' } as const)[verb], { text: factText(f) });
      });
    },
    add: (text: string, kind: FactKind) =>
      run('save', async () => {
        const r = await post<MemoryFactAddedResponse>('/memory/facts', { text, kind, ...(owner ? { owner: `character:${owner}` } : {}) });
        return r.reinforced ? t('toast.reinforced') : t('toast.added');
      }),
  };
}

export type FactWrites = ReturnType<typeof useWrites>;
