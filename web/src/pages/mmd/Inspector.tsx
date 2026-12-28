import { Trans, useTranslation } from 'react-i18next';
import type { MmdDetail, MmdEntry } from '../../bridge';
import { useDevMode } from '../../shell/devMode';
import { Btn, NumberField, Switch } from '../../ui';
import { VocalVolume } from './Tracks';
import type { DanceSound } from './useSound';
import styles from './Inspector.module.css';

interface InspectorProps {
  entry: MmdEntry;
  /** `mmd.detail` of it; null while it is read, when no character has it baked, and when the read failed. */
  detail: MmdDetail | null;
  sound: DanceSound;
  editOff: string | null;
  onMedia: () => void;
  onRename: () => void;
  onRemove: () => void;
}

export function Inspector({ entry, detail, sound, editOff, onMedia, onRename, onRemove }: InspectorProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  const dev = useDevMode();
  const face = detail?.face;
  const cam = detail?.camera;
  const b = { b: <b /> };
  const placed = sound.value, off = { disabled: editOff != null, disabledReason: editOff ?? '' };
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
      {(placed?.bgm || placed?.lyrics) && (
        <div className={styles.offsets} data-fact="bgm">
          {placed.bgm && (
            <label className={styles.offset} title={t('inspector.offsetTip')}>
              {t('import.offset')}
              <NumberField label={t('import.offset')} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={placed.bgm.offsetS} {...off} onChange={(s) => sound.set({ ...placed, bgm: { offsetS: s ?? 0 } })} />
            </label>
          )}
          {placed.vocal && (
            <>
              <label className={styles.offset} title={t('inspector.vocalOffsetTip')}>
                {t('import.vocalOffset')}
                <NumberField label={t('import.vocalOffset')} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={placed.vocal.offsetS} {...off} onChange={(s) => sound.set({ ...placed, vocal: { ...placed.vocal!, offsetS: s ?? 0 } })} />
              </label>
              <label className={styles.offset}>
                {t('import.vocalVolume')}
                <VocalVolume size="sm" value={placed.vocal.volume} {...off} onChange={(volume) => sound.set({ ...placed, vocal: { ...placed.vocal!, volume } })} />
              </label>
            </>
          )}
          {placed.lyrics && (
            <>
              <label className={styles.offset} title={t('inspector.lyricsOffsetTip')}>
                {t('import.lyricsOffset')}
                <NumberField label={t('import.lyricsOffset')} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={placed.lyrics.offsetS} {...off} onChange={(s) => sound.set({ ...placed, lyrics: { ...placed.lyrics!, offsetS: s ?? 0 } })} />
              </label>
              <span className={styles.offset}>
                <span aria-hidden="true">{t('inspector.showLyrics')}</span>
                <Switch label={t('inspector.showLyrics')} size="xs" checked={placed.lyrics.shown} {...off} onChange={(shown) => sound.set({ ...placed, lyrics: { ...placed.lyrics!, shown } })} />
              </span>
            </>
          )}
        </div>
      )}
      <div className={styles.ops} role="group" aria-label={t('inspector.opsAria')}>
        <Btn size="xs" disabled={editOff != null} disabledReason={editOff ?? ''} onClick={onMedia}>
          {t('inspector.changeMedia')}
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
