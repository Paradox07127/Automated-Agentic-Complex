import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { type ImportState, MOTION_EXTENSIONS } from '../../../../protocol/ui-bridge/motion.mts';
import { Btn, SecHead } from '../../ui';
import { DarkRow } from '../../ui/game';
import { useCompact } from './compact';
import { importPct, importStageLabel } from '../../features/character/useImportState';
import type { MotionImport } from './useMotionImport';
import styles from './ImportPane.module.css';

interface ImportPaneProps {
  motionImport: MotionImport;
  importing: ImportState;
}

/** motion_tool's stages in order for a motion that is not a VMD (TAKE_STAGES), then the reload; a VMD inserts `sample` after `read`. */
const TAKE = ['read', 'retarget', 'write', 'publish', 'reload'];
const VMD = ['read', 'sample', 'retarget', 'write', 'publish', 'reload'];
const FORMATS = MOTION_EXTENSIONS.map((e) => e.toUpperCase()).join(' / ');

export function ImportPane(p: ImportPaneProps) {
  const { t } = useTranslation(['character', 'common']);
  const { importing, motionImport } = p;
  // The stage chain learns it is a VMD once `sample` shows up, and keeps that cell until the import ends.
  const [vmd, setVmd] = useState(false);
  if (importing.stage === 'sample' && !vmd) setVmd(true);
  if (!importing.running && vmd) setVmd(false);
  const running = importing.running && (importing.kind === 'motion' || importing.kind === 'mmd');
  const busy = motionImport.running || importing.running;
  const stages = vmd ? VMD : TAKE;
  const now = importing.stage == null ? -1 : stages.indexOf(importing.stage);
  const pct = importPct(importing);
  const { note } = motionImport;
  const compact = useCompact();

  return (
    <div className={styles.imp} data-import-pane="" data-of="motion">
      <section className={styles.mgrp} aria-label={t('common:nav.motions')}>
        <SecHead title={t('common:nav.motions')} right={<span className={styles.fm}>{FORMATS}</span>} />
        <div className={styles.ikBand}>
          <Btn variant="primary" size="lg" go loading={busy} disabled={busy} disabledReason={t('heads.importing')} onClick={motionImport.run}>
            {motionImport.running ? t('importPane.running') : t('importPane.start')}
          </Btn>
          <span className={styles.ikTx}>
            <b>{t('importPane.hint')}</b>
            <span>{t('importPane.drop')}</span>
          </span>
        </div>
        {running && (
          <div className={styles.run} role="status" aria-label={t('importPane.progress')}>
            <div className={styles.runTop}>
              <b title={importing.title ?? undefined}>{importing.title ?? t('importPane.untitled')}</b>
              <span className={styles.runK}>{t('importPane.stage', { stage: importStageLabel(importing.stage) })}</span>
              <span className={styles.pct}>
                {pct}
                <small>%</small>
              </span>
            </div>
            <ol className={styles.chain} style={{ '--n': stages.length } as CSSProperties}>
              {stages.map((s, i) => (
                <li key={s} data-s={now < 0 ? undefined : i < now ? 'done' : i === now ? 'now' : undefined}>
                  <span className={styles.chNo}>{String(i + 1).padStart(2, '0')}</span>
                  <span className={styles.chT} title={importStageLabel(s)}>{importStageLabel(s)}</span>
                </li>
              ))}
            </ol>
            <span className={styles.pbar} aria-hidden="true">
              <i style={{ width: `${pct}%` }} />
            </span>
          </div>
        )}
        {note && (
          <div data-motion-import="" role="status">
            {note.ok ? (
              <DarkRow mark="ok" title={note.text} compact={compact} />
            ) : (
              <DarkRow mark="warn" title={t('importPane.failed')} sub={note.reason ?? note.text} compact={compact} />
            )}
          </div>
        )}
      </section>
    </div>
  );
}
