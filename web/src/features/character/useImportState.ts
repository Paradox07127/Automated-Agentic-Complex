import { useEffect, useState } from 'react';
import { getBridge, type ImportState } from '../../bridge';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

const STAGE: Record<string, string> = labelTable(
  ['read', 'sample', 'retarget', 'compose', 'write', 'validate', 'publish', 'reload'] as const,
  (id) => i18next.t(`features:character.importStage.${id}`),
);

/** A progress stage in words; 准备中 before the first one. */
export const importStageLabel = (stage: string | null) => (stage == null ? i18next.t('common:status.preparing') : (STAGE[stage] ?? stage));

const IDLE: ImportState = { running: false, kind: null, title: null, stage: null, fraction: 0 };

/** `character.importState`, then each `character.onImport`; stays idle when the read fails. */
export function useImportState(): ImportState {
  const [state, setState] = useState<ImportState>(IDLE);
  useEffect(() => {
    const ops = getBridge().character;
    let pushed = false;
    let live = true;
    ops.importState().then((s) => live && !pushed && setState(s), () => {});
    const off = ops.onImport((s) => {
      pushed = true;
      setState(s);
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  return state;
}
