import { useTranslation } from 'react-i18next';
import { LoadBar } from '../../ui/game';
import { importPct, importStageLabel } from './useImportState';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './ImportRun.module.css';

/** The package import running now: the folder's name, its stage, the percent and the shared loading line. */
export function ImportRun({ state }: { state: ImportState }) {
  const { t } = useTranslation('features');
  const pct = importPct(state);
  return (
    <div className={styles.run} role="status" aria-label={t('character.importRun.label')}>
      <div className={styles.top}>
        <b>{state.title}</b>
        <span className={styles.k}>
          {t('character.importRun.kind')} │ {importStageLabel(state.stage)}
        </span>
        <span className={styles.pct}>
          {pct}
          <small>%</small>
        </span>
      </div>
      <div className={styles.bar}>
        <LoadBar fraction={state.fraction} name={importStageLabel(state.stage)} tone="dark" bare />
      </div>
    </div>
  );
}
