import { Trans, useTranslation } from 'react-i18next';
import type { MmdDetail, MmdEntry } from '../../bridge';
import { useDevMode } from '../../shell/devMode';
import { Btn, NumberField } from '../../ui';
import type { Offset } from './useOffset';
import styles from './Inspector.module.css';

interface InspectorProps {
  entry: MmdEntry;
  /** `mmd.detail` of it; null while it is read, when no character has it baked, and when the read failed. */
  detail: MmdDetail | null;
  offset: Offset;
  editOff: string | null;
  onMedia: () => void;
  onRename: () => void;
  onRemove: () => void;
}

export function Inspector({ entry, detail, offset, editOff, onMedia, onRename, onRemove }: InspectorProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const dev = useDevMode();
  const face = detail?.face;
  const cam = detail?.camera;
  const b = { b: <b /> };
  return (
    <section className={styles.insp} data-theme="dark" aria-label={t('inspector.aria')} data-mmd-detail={entry.id}>
      {detail && (
        <p className={styles.facts}>
          {face && (
            <>
              {dev && (
                <span data-fact="face">
                  <Trans t={t} i18nKey="inspector.mapped" count={face.mapped.length} components={b} />
                </span>
              )}
              <span data-fact="blink">{t(face.blinkFromDance ? 'inspector.danceBlink' : 'inspector.autoBlink')}</span>
            </>
          )}
          {dev && cam && (
            <>
              <span data-fact="camera">
                <Trans t={t} i18nKey="inspector.cuts" count={cam.cuts.length} components={b} />
              </span>
              <span data-fact="fov">{t('inspector.fov', { from: Math.round(cam.fovDeg[0]), to: Math.round(cam.fovDeg[1]) })}</span>
            </>
          )}
        </p>
      )}
      {offset.value !== null && (
        <div className={styles.offset} data-fact="bgm">
          <span title={t('inspector.offsetTip')}>{t('import.offset')}</span>
          <NumberField label={t('import.offset')} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={offset.value} disabled={editOff != null} disabledReason={editOff ?? ''} onChange={(s) => offset.set(s ?? 0)} />
        </div>
      )}
      <div className={styles.ops} role="group" aria-label={t('inspector.opsAria')}>
        <Btn size="xs" disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onMedia}>
          {t('inspector.changeAudio')}
        </Btn>
        <Btn size="xs" disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onRename}>
          {t('inspector.rename')}
        </Btn>
        <span className={styles.del}>
          <Btn size="xs" disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onRemove}>
            {t('inspector.remove')}
          </Btn>
        </span>
      </div>
    </section>
  );
}
