import { useTranslation } from 'react-i18next';
import type { MmdEntry } from '../../bridge';
import { PART_S, trimmed } from './trim';
import { IconBtn, NumberField, Switch } from '../../ui';
import { VocalVolume } from './Tracks';
import type { DanceSound } from './useSound';
import styles from './Offsets.module.css';

/** Where the music, the vocal and the lyrics lie in one dance, what of it she dances and how much of its face she shows: each change is saved by itself. `here`: where she is in
 *  it, null while it is not on. */
export function Offsets({ entry, sound, editOff, here }: { entry: MmdEntry; sound: DanceSound; editOff: string | null; here: () => number | null }) {
  const { t } = useTranslation('mmd');
  const at = sound.of(entry), off = { disabled: editOff != null, disabledReason: editOff ?? '' };
  const set = (to: Partial<typeof at>) => sound.set(entry, { ...at, ...to });
  const seconds = (label: string, tip: string, value: number, onChange: (offsetS: number) => void) => (
    <label className={styles.offset} title={tip}>
      {label}
      <NumberField label={label} size="sm" step={0.05} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={value} {...off} onChange={(s) => onChange(s ?? 0)} />
    </label>
  );
  const { durationS } = entry, trim = at.trim ?? { from: 0, to: durationS };
  const end = (which: 'from' | 'to', label: string, min: number, max: number) => {
    const put = (s: number | null) => s !== null && s >= min && s <= max && set({ trim: trimmed({ ...trim, [which]: s }, durationS) });
    return (
      <div className={styles.offset} role="group" aria-label={label}>
        <span aria-hidden="true">{label}</span>
        <span className={styles.end}>
          <NumberField label={label} size="sm" step={0.1} min={min} max={max} format={(s) => s.toFixed(2)} unit={t('import.seconds')} value={trim[which]} {...off} onChange={put} />
          <IconBtn icon="loc" size="sm" label={t('inspector.useHere')} {...off} onClick={() => put(here())} />
        </span>
      </div>
    );
  };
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
      {end('from', t('inspector.startAt'), 0, Math.max(0, trim.to - PART_S))}
      {end('to', t('inspector.endAt'), trim.from + PART_S, durationS)}
      {entry.hasFace && (
        <label className={styles.offset}>
          {t('inspector.faceWeight')}
          <NumberField label={t('inspector.faceWeight')} size="sm" unit="%" int min={0} max={100} step={5} value={Math.round(at.faceWeight * 100)} {...off} onChange={(v) => set({ faceWeight: (v ?? 100) / 100 })} />
        </label>
      )}
    </div>
  );
}
