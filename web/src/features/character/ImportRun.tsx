import { useTranslation } from 'react-i18next';
import { IconBtn } from '../../ui';
import { LoadBar } from '../../ui/game';
import { cancelConversion, installing, useConversion } from './conversion';
import { importPct, importStageLabel } from './useImportState';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './ImportRun.module.css';

/** The package import running now: the folder's name, its stage, the percent and the shared loading line; 取消导入 at the end while a
 *  model converts. */
export function ImportRun({ state }: { state: ImportState }) {
  const { t } = useTranslation(['features', 'character']);
  const { task, stopping } = useConversion();
  const pct = importPct(state);
  return (
    <div className={styles.run} data-theme="dark" role="status" aria-label={t('character.importRun.label')}>
      <div className={styles.top}>
        <b title={state.title ?? undefined}>{state.title}</b>
        <span className={styles.k}>
          {t('character.importRun.kind')} │ {importStageLabel(state.stage)}
        </span>
        <span className={styles.pct}>
          {pct}
          <small>%</small>
        </span>
        {task !== null && (
          <span className={styles.stop}>
            <IconBtn icon="close" size="sm" label={t('character:importer.cancel')} disabled={stopping || installing(state)} disabledReason={installing(state) ? t('character:importer.installing') : undefined} onClick={cancelConversion} />
          </span>
        )}
      </div>
      <div className={styles.bar}>
        <LoadBar fraction={state.fraction} name={importStageLabel(state.stage)} tone="dark" bare />
      </div>
    </div>
  );
}
