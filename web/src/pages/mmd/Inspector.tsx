import { Trans, useTranslation } from 'react-i18next';
import type { MmdDetail, MmdEntry } from '../../bridge';
import { Btn } from '../../ui';
import { ReadError } from './Library';
import styles from './Inspector.module.css';

/** The music's offset in seconds to two places; a lead of the music is written with a minus. */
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

/** 检查器「当前舞蹈」（.cr-insp），在选中的行下面展开：音乐偏移、映射的表情数、眨眼、切镜次数、视场角连成一行，没有的项不画；底下更换音频、重命名，「删除…」靠右。 */
export function Inspector({ entry, detail, readError, onRetry, editOff, onMedia, onRename, onRemove }: InspectorProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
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
              <span data-fact="face">
                <Trans t={t} i18nKey="inspector.mapped" values={{ n: face.mapped.length }} components={b} />
              </span>
              <span data-fact="blink">{t(face.blinkFromDance ? 'inspector.danceBlink' : 'inspector.autoBlink')}</span>
            </>
          )}
          {cam && (
            <>
              <span data-fact="camera">
                <Trans t={t} i18nKey="inspector.cuts" values={{ n: cam.cuts.length }} components={b} />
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
