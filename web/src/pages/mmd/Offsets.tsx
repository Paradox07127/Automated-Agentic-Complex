import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { NumberField, Switch } from '../../ui';
import { VocalVolume } from './Tracks';
import type { DanceSound } from './useSound';
import styles from './Offsets.module.css';

/** Where the music, the vocal and the lyrics lie in one dance: each change is heard at once and saved by itself. */
export function Offsets({ entry, sound, editOff }: { entry: MmdEntry; sound: DanceSound; editOff: string | null }) {
  const { t } = useTranslation('mmd');
  const at = sound.of(entry), off = { disabled: editOff != null, disabledReason: editOff ?? '' };
  const set = (to: Partial<typeof at>) => sound.set(entry, { ...at, ...to });
  const seconds = (label: string, tip: string, value: number, onChange: (offsetS: number) => void) => (
    <label className={styles.offset} title={tip}>
      {label}
      <NumberField label={label} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={value} {...off} onChange={(s) => onChange(s ?? 0)} />
    </label>
  );
  return (
    <div className={styles.offsets} data-mmd-detail={entry.id}>
      {at.bgm && seconds(t('import.offset'), t('inspector.offsetTip'), at.bgm.offsetS, (offsetS) => set({ bgm: { offsetS } }))}
      {at.vocal && (
        <>
          {seconds(t('import.vocalOffset'), t('inspector.vocalOffsetTip'), at.vocal.offsetS, (offsetS) => set({ vocal: { ...at.vocal!, offsetS } }))}
          <label className={styles.offset}>
            {t('import.vocalVolume')}
            <VocalVolume value={at.vocal.volume} {...off} onChange={(volume) => set({ vocal: { ...at.vocal!, volume } })} />
          </label>
        </>
      )}
      {at.lyrics && (
        <>
          {seconds(t('import.lyricsOffset'), t('inspector.lyricsOffsetTip'), at.lyrics.offsetS, (offsetS) => set({ lyrics: { ...at.lyrics!, offsetS } }))}
          <span className={styles.offset}>
            <span aria-hidden="true">{t('inspector.showLyrics')}</span>
            <Switch label={t('inspector.showLyrics')} size="xs" checked={at.lyrics.shown} {...off} onChange={(shown) => set({ lyrics: { ...at.lyrics!, shown } })} />
          </span>
        </>
      )}
    </div>
  );
}
