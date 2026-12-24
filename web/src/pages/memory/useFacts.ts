import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, patch, post, put, seg } from '../../bridge/agentd';
import { isConflict } from '../../domain/errorText';
import type { MemoryFactAddedResponse, MemoryFactVersionResponse } from '../../bridge/agentd-routes.generated';
import { FACTS_KEY, factsKey, type MemoryView } from '../../data/memory';
import { factWrite, type Fact, type FactKind } from '../../domain';
import { toast } from '../../shell/toast';
import { errorText } from '../../features/error/recordError';
import { factText } from './model';

/** `toast.failed.*`: what a failed write could not do. */
type FailVerb = 'correct' | 'delete' | 'quiet' | 'unquiet' | 'save';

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
    forget: (f: Fact) =>
      run('delete', async () => {
        await del(`/memory/facts/${seg(f.id)}?expected_version=${f.version}`);
        setRow(f.id, () => null);
        return t('toast.deleted', { text: factText(f) });
      }),
    correct: (f: Fact, text: string) =>
      run('correct', async () => {
        const r = await patch<MemoryFactVersionResponse>(`/memory/facts/${seg(f.id)}`, factWrite(f, text));
        setRow(f.id, (x) => ({ ...x, text, version: r.version }));
        return t('toast.updated');
      }),
    /** 不再提及: kept, never brought up unasked. */
    quiet: (f: Fact, on: boolean) =>
      run(on ? 'quiet' : 'unquiet', async () => {
        await put(`/memory/facts/${seg(f.id)}/quiet`, { quiet: on });
        setRow(f.id, (x) => ({ ...x, quiet: on }));
        return t(on ? 'toast.quieted' : 'toast.unquieted', { text: factText(f) });
      }),
    add: (text: string, kind: FactKind) =>
      run('save', async () => {
        const r = await post<MemoryFactAddedResponse>('/memory/facts', { text, kind, ...(owner ? { owner: `character:${owner}` } : {}) });
        return r.reinforced ? t('toast.reinforced') : t('toast.added');
      }),
  };
}

export type FactWrites = ReturnType<typeof useWrites>;
