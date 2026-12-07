// 角色页 动作 →「导入」: the motion import.
import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { ImportedMotionEntry, ImportState } from '../../bridge';
import { ErrBar, Icon, SecHead } from '../../ui';
import { DarkRow, WhiteCapsule, YellowKey } from '../../ui/game';
import { useCompact } from './compact';
import { motionFormatLabel } from '../../features/character/labels';
import { MotionEditDialog, type MotionEdit } from '../../features/character/MotionEditDialog';
import { importStageLabel, useImportState } from '../../features/character/useImportState';
import type { MotionImport } from './useMotionImport';
import type { MotionLibrary } from '../../features/character/useMotionLibrary';
import styles from './ImportPane.module.css';

export interface ImportPaneProps {
  /** Absent without an avatar. */
  motionImport?: MotionImport;
  library?: MotionLibrary;
  offline: boolean;
  /** A switch is running: input pauses. */
  lock: boolean;
}

export function ImportPane(p: ImportPaneProps) {
  return <MotionImportPane {...p} importing={useImportState()} />;
}

/** motion_tool's stages in order for a motion that is not a VMD (TAKE_STAGES), then the reload; a VMD inserts `sample` after `read`. */
const TAKE = ['read', 'retarget', 'write', 'publish', 'reload'];
const VMD = ['read', 'sample', 'retarget', 'write', 'publish', 'reload'];
/** app/electron/src/common/imports.ts MOTION_EXTENSIONS. */
const FORMATS = 'VMD / BVH / GLB / GLTF / VRMA / FBX';

/** `createdAt` as MM-DD HH:mm local time; null when the host has none or it does not parse. */
function when(at: string | null) {
  const d = at == null ? null : new Date(at);
  if (!d || Number.isNaN(d.getTime())) return null;
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 动作 → 导入: the import key, the running import's stages, the last result, then the imported motions with 改名 and 删除. */
function MotionImportPane(p: ImportPaneProps & { importing: ImportState }) {
  const { t } = useTranslation(['character', 'common']);
  const { importing, motionImport } = p;
  const [dialog, setDialog] = useState<MotionEdit | null>(null);
  // An open 改名 or 删除 belongs to the character it was opened on.
  const [dialogOf, setDialogOf] = useState(p.library?.character);
  if (dialogOf !== p.library?.character) {
    setDialogOf(p.library?.character);
    setDialog(null);
  }
  // The stage chain learns it is a VMD once `sample` shows up, and keeps that cell until the import ends.
  const [vmd, setVmd] = useState(false);
  if (importing.stage === 'sample' && !vmd) setVmd(true);
  if (!importing.running && vmd) setVmd(false);
  const editOff = p.offline ? t('shared.notRunning') : p.lock ? t('shared.switchLock') : p.library?.busy ? t('importPane.busy') : null;
  // VMD dances live in the shared MMD library.
  const motions: ImportedMotionEntry[] = Object.values(p.library?.byId ?? {}).filter((m) => m.format !== 'vmd');
  const running = importing.running && (importing.kind === 'motion' || importing.kind === 'mmd');
  const busy = motionImport?.running === true || importing.running;
  const stages = vmd ? VMD : TAKE;
  const now = importing.stage == null ? -1 : stages.indexOf(importing.stage);
  const pct = Math.round(Math.min(1, Math.max(0, importing.fraction)) * 100);
  const note = motionImport?.note;
  const compact = useCompact();

  return (
    <div className={styles.imp} data-import-pane="" data-of="motion">
      {motionImport && (
        <section className={styles.mgrp} aria-label={t('common:nav.motions')}>
          <SecHead title={t('common:nav.motions')} right={<span className={styles.fm}>{FORMATS}</span>} />
          <div className={styles.ikey}>
            <YellowKey label={motionImport.running ? t('importPane.running') : t('importPane.start')} icon="upload" busy={busy} disabled={busy} onClick={motionImport.run} />
            <span className={styles.ikTx}>
              <b>{t('importPane.hint')}</b>
              <span>{t('importPane.drop')}</span>
              <span>{t('importPane.vmd')}</span>
            </span>
          </div>
          {running && (
            <div className={styles.run} role="status" aria-label={t('importPane.progress')}>
              <div className={styles.runTop}>
                <b>{importing.title ?? t('importPane.untitled')}</b>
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
                    <span className={styles.chT}>{importStageLabel(s)}</span>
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
          {p.library?.error != null && <ErrBar message={t('importPane.readFailed', { error: p.library.error })} onRetry={p.library.refetch} />}
          {motions.length > 0 && (
            <>
              <SecHead title={t('importPane.imported')} />
              <ul className={styles.mlist} aria-label={t('importPane.importedList')}>
                {motions.map((m) => (
                  <li key={m.id} className={styles.irow} role="group" aria-label={m.title} data-imported-motion={m.id}>
                    <span className={styles.irLead}>
                      <span className={styles.fmt}>{motionFormatLabel(m.format)}</span>
                    </span>
                    <span className={styles.irNm}>
                      <b>{m.title}</b>
                      {m.hasBgm && <span className={styles.media}>BGM</span>}
                    </span>
                    <span className={styles.irDu}>
                      {m.durationS.toFixed(1)}
                      <small>s</small>
                    </span>
                    <span className={styles.irWarn} title={m.warnings.join('\n') || undefined}>
                      {m.warnings.length > 0 && (
                        <>
                          <Icon name="warn" size={12} />
                          {t('importPane.warnings', { count: m.warnings.length })}
                        </>
                      )}
                    </span>
                    <span className={styles.irAt}>{when(m.createdAt)}</span>
                    <span className={styles.irActs}>
                      <WhiteCapsule label={t('importPane.rename')} icon="g-rename" size="sm" disabled={editOff != null} disabledReason={editOff ?? undefined} onClick={() => setDialog({ kind: 'rename', id: m.id, title: m.title })} />
                      <WhiteCapsule label={t('common:actions.delete')} icon="del" size="sm" disabled={editOff != null} disabledReason={editOff ?? undefined} onClick={() => setDialog({ kind: 'remove', id: m.id })} />
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {p.library && dialog && <MotionEditDialog edit={dialog} removeNote={t('importPane.removeNote')} onEdit={setDialog} library={p.library} />}
        </section>
      )}
    </div>
  );
}
