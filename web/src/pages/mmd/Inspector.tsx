import { Trans, useTranslation } from 'react-i18next';
import type { MmdDetail, MmdEntry } from '../../bridge';
import { useDevMode } from '../../shell/devMode';
import { Btn } from '../../ui';
import { ReadError } from './Library';
import styles from './Inspector.module.css';

const offsetText = (s: number) => `${s < 0 ? '−' : ''}${Math.abs(s).toFixed(2)}`;

interface InspectorProps {
  entry: MmdEntry;
  /** `mmd.detail` of it; null while it is read, when no character has it baked, and when the read failed. */
  detail: MmdDetail | null;
  /** The failed read's sentence; null while it is read, once read, and when no character has it baked. */
  readError: string | null;
  onRetry: () => void;
  editOff: string | null;
  onMedia: () => void;
  onRename: () => void;
  onRemove: () => void;
}

export function Inspector({ entry, detail, readError, onRetry, editOff, onMedia, onRename, onRemove }: InspectorProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const dev = useDevMode();
  const face = detail?.face;
  const cam = detail?.camera;
  const offset = detail?.bgm?.offsetS;
  const b = { b: <b /> };
  return (
    <section className={styles.insp} data-theme="dark" aria-label={t('inspector.aria')} data-mmd-detail={entry.id}>
      {readError != null && <ReadError message={readError} onRetry={onRetry} />}
      {detail && (
        <p className={styles.facts}>
          {offset != null && (
            <span data-fact="bgm">
              <Trans t={t} i18nKey="inspector.offset" values={{ value: offsetText(offset) }} components={b} />
            </span>
          )}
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
