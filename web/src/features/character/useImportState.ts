import { useEffect, useState } from 'react';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';
import { IMPORT_IDLE, type ImportState } from '../../../../protocol/ui-bridge/motion.mts';

const STAGE: Record<string, string> = labelTable(
  ['read', 'sample', 'retarget', 'compose', 'write', 'validate', 'publish', 'textures', 'motions', 'package', 'reload'] as const,
  (id) => i18next.t(`features:character.importStage.${id}`),
);

export const importStageLabel = (stage: string | null) => (stage == null ? i18next.t('common:status.preparing') : (STAGE[stage] ?? stage));

export const importPct = (s: ImportState) => Math.round(Math.min(1, Math.max(0, s.fraction)) * 100);

export function useImportState(): ImportState {
  const [state, setState] = useState<ImportState>(IMPORT_IDLE);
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
