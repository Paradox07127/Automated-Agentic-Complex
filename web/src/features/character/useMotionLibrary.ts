import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getBridge, type ImportedMotionEntry, type MotionEditFailure, type MotionRemoveResult, type MotionRenameResult } from '../../bridge';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { motionImportReason } from './labels';

export interface MotionLibrary {
  /** The character it lists and edits. */
  character: string;
  /** Her imported motions by action id; empty while loading or before a list succeeded. A failed reread keeps the last list. */
  byId: Record<string, ImportedMotionEntry>;
  rename: (id: string, title: string) => void;
  remove: (id: string) => void;
  /** A rename or remove is running. */
  busy: boolean;
  /** Why the last list read failed; null when it did not. */
  error: string | null;
  refetch: () => void;
}

const NONE: Record<string, ImportedMotionEntry> = {};

/** A list the host answered with `ok: false`: thrown, so the query keeps the last list. */
class ListFailure extends Error {
  readonly failure: MotionEditFailure;
  constructor(failure: MotionEditFailure) {
    super(failure.reason);
    this.failure = failure;
  }
}

const hostText = (e: unknown) => i18next.t((e as { code?: string } | null)?.code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse');

/** `character.listImportedMotions` of `character` with rename and remove; `onChanged` runs once the avatar is back with the change. */
export function useMotionLibrary({ character, onChanged }: { character: string; onChanged: () => void }): MotionLibrary {
  const enabled = getBridge().capabilities.avatar && character !== '';
  const list = useQuery({
    queryKey: ['character', 'importedMotions', character],
    queryFn: async () => {
      const r = await getBridge().character.listImportedMotions(character);
      if (!r.ok) throw new ListFailure(r);
      return r.motions;
    },
    enabled,
  });
  const [busy, setBusy] = useState(false);
  const data = list.data;
  const byId = useMemo(() => (data ? Object.fromEntries(data.map((m) => [m.id, m])) : NONE), [data]);
  const refetch = () => void list.refetch();
  const error = !list.isError ? null : list.error instanceof ListFailure ? motionImportReason(list.error.failure.reason, list.error.failure.detail) : hostText(list.error);

  const edit = (what: 'rename' | 'remove', call: Promise<MotionRenameResult | MotionRemoveResult>) => {
    const failed = (reason: string) => i18next.t(`features:character.motionLibrary.${what}Failed`, { reason });
    setBusy(true);
    call.then(
      (r) => {
        setBusy(false);
        if (r.ok) {
          refetch();
          onChanged();
        } else toast(failed(motionImportReason(r.reason, r.detail)), { severity: 'danger' });
      },
      (e: unknown) => {
        setBusy(false);
        toast(failed(hostText(e)), { severity: 'danger' });
      },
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
