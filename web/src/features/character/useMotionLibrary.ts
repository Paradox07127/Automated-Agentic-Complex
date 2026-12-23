import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getBridge, type ImportedMotionEntry, type MotionEditFailure, type MotionRemoveResult, type MotionRenameResult } from '../../bridge';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { hostText, motionImportReason } from './labels';

export interface MotionLibrary {
  character: string;
  /** Her imported motions by action id; empty while loading or before a list succeeded. A failed reread keeps the last list. */
  byId: Record<string, ImportedMotionEntry>;
  rename: (id: string, title: string) => void;
  remove: (id: string) => void;
  busy: boolean;
  /** Why the last list read failed; null when it did not. */
  error: string | null;
  refetch: () => void;
}

export function useMotionLibrary({ character, onChanged }: { character: string; onChanged: () => void }): MotionLibrary {
  const enabled = getBridge().capabilities.avatar && character !== '';
  const list = useQuery({
    queryKey: ['character', 'importedMotions', character],
    queryFn: async () => {
      const r = await getBridge().character.listImportedMotions(character);
      if (!r.ok) throw r;
      return r.motions;
    },
    enabled,
  });
  const [busy, setBusy] = useState(false);
  const data = list.data;
  const byId = useMemo(() => Object.fromEntries((data ?? []).map((m) => [m.id, m])), [data]);
  const refetch = () => void list.refetch();
  const failure = list.error as Partial<MotionEditFailure> | null;
  const error = failure && (failure.reason != null ? motionImportReason(failure.reason, failure.detail) : hostText(failure));

  const edit = (what: 'rename' | 'remove', call: Promise<MotionRenameResult | MotionRemoveResult>) => {
    const failed = (reason: string) => i18next.t(`features:character.motionLibrary.${what}Failed`, { reason });
    setBusy(true);
    call.finally(() => setBusy(false)).then(
      (r) => {
        if (r.ok) {
          refetch();
          onChanged();
        } else toast(failed(motionImportReason(r.reason, r.detail)), { severity: 'danger' });
      },
      (e: unknown) => toast(failed(hostText(e)), { severity: 'danger' }),
    );
  };

  return {
    character,
    byId,
    rename: (id, title) => edit('rename', getBridge().character.renameMotion(character, id, title)),
    remove: (id) => edit('remove', getBridge().character.removeMotion(character, id)),
    busy,
    error,
    refetch,
  };
}
