import { useMemo, useState } from 'react';
import { shellReason } from '../../domain/errorText';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type ImportedMotionEntry, type MotionRemoveResult, type MotionRenameResult } from '../../bridge';
import i18next from '../../i18n';
import { settled, toast } from '../../shell/toast';
import type { RegionSource } from '../../ui';
import { motionImportReason } from './labels';

export interface MotionLibrary {
  character: string;
  /** Her imported motions by action id; empty while loading or before a list succeeded. A failed reread keeps the last list. */
  byId: Record<string, ImportedMotionEntry>;
  rename: (id: string, title: string) => void;
  remove: (id: string) => void;
  busy: boolean;
  list: RegionSource<ImportedMotionEntry[]>;
  refresh: () => void;
}

export function useMotionLibrary(character: string): MotionLibrary {
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: ['character', 'importedMotions', character],
    queryFn: async () => {
      const r = await getBridge().character.listImportedMotions(character);
      if (!r.ok) throw new Error(motionImportReason(r.reason, r.detail));
      return r.motions;
    },
    enabled: character !== '',
  });
  const [busy, setBusy] = useState(false);
  const data = list.data;
  const byId = useMemo(() => Object.fromEntries((data ?? []).map((m) => [m.id, m])), [data]);
  const refresh = () => {
    for (const key of ['motions', 'importedMotions', 'motion-graph', 'her-motions']) {
      void qc.invalidateQueries({ queryKey: ['character', key, character] });
    }
  };

  const edit = (what: 'rename' | 'remove', id: string, call: Promise<MotionRenameResult | MotionRemoveResult>) => {
    const about = [`imported:${character}:${what}:${id}`];
    const failed = (reason: string) => toast(i18next.t(`features:character.motionLibrary.${what}Failed`, { reason }), { severity: 'danger', about });
    setBusy(true);
    call.finally(() => setBusy(false)).then(
      (r) => {
        if (!r.ok) return failed(motionImportReason(r.reason, r.detail));
        settled(about);
        refresh();
      },
      (e: unknown) => failed(shellReason(e)),
    );
  };

  return {
    character,
    byId,
    rename: (id, title) => edit('rename', id, getBridge().character.renameMotion(character, id, title)),
    remove: (id) => edit('remove', id, getBridge().character.removeMotion(character, id)),
    busy,
    list,
    refresh,
  };
}
