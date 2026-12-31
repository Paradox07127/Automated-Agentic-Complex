import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { Field, IconBtn, Menu, NumberField, Select } from '../../ui';
import i18next from '../../i18n';
import { VOCAL_VOLUME_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './ImportDialog.module.css';

export const NONE = 'none';

/** The offset field: empty is none, else a finite number of seconds; undefined when it does not read. */
export const offsetOf = (text: string): number | null | undefined => {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
};

/** A dance's music, the vocal over it when `apart`, and its lyrics, as the form holds them: `audio`, `voice` and `lyrics` are indices into their files, or NONE. */
export interface Sound {
  audio: string;
  offset: string;
  apart: boolean;
  voice: string;
  voiceOffset: string;
  /** 1 as the file has it. */
  volume: number;
  lyrics: string;
  lyricsOffset: string;
}

export const hasVocal = (s: Sound) => s.audio !== NONE && s.apart;

/** Why the sound or the lyrics cannot be used as chosen. */
export const soundFault = (s: Sound): string | null =>
  s.audio !== NONE && offsetOf(s.offset) === undefined ? i18next.t('mmd:import.badOffset')
    : hasVocal(s) && s.voice === NONE ? i18next.t('mmd:import.needVocal')
      : hasVocal(s) && offsetOf(s.voiceOffset) === undefined ? i18next.t('mmd:import.badVocalOffset')
        : s.lyrics !== NONE && offsetOf(s.lyricsOffset) === undefined ? i18next.t('mmd:import.badLyricsOffset') : null;

export type Track = 'audio' | 'voice' | 'lyrics';
const OTHER = { audio: 'import.otherAudio', voice: 'import.otherVocal', lyrics: 'import.otherLyrics' } as const;

interface TracksProps {
  sound: Sound;
  audio: { name: string }[];
  voices: { name: string }[];
  lyrics: { name: string }[];
  onChange: (to: Partial<Sound>) => void;
  onPick: (track: Track) => void;
}

/** The cells of `.media` that choose a dance's music, vocal and lyrics. */
export function Tracks({ sound, audio, voices, lyrics, onChange, onPick }: TracksProps) {
  const { t } = useTranslation('mmd');
  const vocal = hasVocal(sound);
  const noAudio = sound.audio === NONE ? t('import.fileFirst', { name: t('import.audio') }) : undefined;
  const file = (track: Track, label: string, files: { name: string }[]) => (
    <div className={styles.audio}>
      <Select label={label} prefix={label} value={sound[track]} options={[{ value: NONE, label: t('import.none') }, ...files.map((f, i) => ({ value: String(i), label: f.name }))]}
        onChange={(v) => onChange({ [track]: v })} />
      <IconBtn icon="folder" label={t(OTHER[track])} size="sm" onClick={() => onPick(track)} />
    </div>
  );
  return (
    <>
      {file('audio', t(vocal ? 'import.backing' : 'import.audio'), audio)}
      <OffsetField label={t('import.offset')} value={sound.offset} off={noAudio} onChange={(offset) => onChange({ offset })} />
      <label className={styles.apart} title={noAudio}>
        <input type="checkbox" className={styles.box} checked={vocal} disabled={noAudio !== undefined}
          // A vocal most often comes from the same recording session as the music, and starts where it does.
          onChange={(e) => onChange({ apart: e.currentTarget.checked, ...(sound.voice === NONE && { voiceOffset: sound.offset }) })} />
        <span>{t('import.vocalApart')}</span>
      </label>
      {vocal && (
        <>
          {file('voice', t('import.vocal'), voices)}
          <OffsetField label={t('import.vocalOffset')} value={sound.voiceOffset} onChange={(voiceOffset) => onChange({ voiceOffset })} />
          <div className={styles.volume}>
            <span className={styles.cap}>{t('import.vocalVolume')}</span>
            <VocalVolume value={sound.volume} onChange={(volume) => onChange({ volume })} />
          </div>
        </>
      )}
      {file('lyrics', t('library.lyrics'), lyrics)}
      <OffsetField label={t('import.lyricsOffset')} value={sound.lyricsOffset} off={sound.lyrics === NONE ? t('import.fileFirst', { name: t('library.lyrics') }) : undefined} onChange={(lyricsOffset) => onChange({ lyricsOffset })} />
    </>
  );
}

interface StagePickProps {
  /** An index into `stages`, or NONE. */
  value: string;
  stages: { name: string }[];
  onChange: (stage: string) => void;
  /** Picks another: a folder when `folder`, where one panel does not take files and folders. */
  onPick: (folder: boolean) => void;
}

/** The cell of `.media` that chooses what stands behind a dance. */
export function StagePick({ value, stages, onChange, onPick }: StagePickProps) {
  const { t } = useTranslation('mmd');
  const label = t('library.stage'), other = t('import.otherStage');
  return (
    <div className={`${styles.audio} ${styles.stage}`}>
      <Select label={label} prefix={label} value={value} options={[{ value: NONE, label: t('import.none') }, ...stages.map((s, i) => ({ value: String(i), label: s.name }))]} onChange={onChange} />
      {getBridge().capabilities.filesOrFolderPicker ? <IconBtn icon="folder" label={other} size="sm" onClick={() => onPick(false)} /> : (
        <Menu label={other} icon="folder" align="right" items={[
          { kind: 'item', label: t('page.pickFiles'), icon: 'file', onSelect: () => onPick(false) },
          { kind: 'item', label: t('page.pickFolder'), icon: 'folder', onSelect: () => onPick(true) },
        ]} />
      )}
    </div>
  );
}

/** `off`: why it cannot be set now. */
function OffsetField({ label, value, off, onChange }: { label: string; value: string; off?: string | undefined; onChange: (v: string) => void }) {
  const { t } = useTranslation('mmd');
  const id = useId();
  return (
    <div className={styles.offset} title={off}>
      <label className={styles.cap} htmlFor={id}>{label}</label>
      <Field id={id} label={label} size="sm" inputMode="decimal" mono value={value} placeholder="0" disabled={off !== undefined} invalid={!off && offsetOf(value) === undefined} suffix={t('import.seconds')} onChange={onChange} />
    </div>
  );
}

export function VocalVolume({ value, onChange, ...field }: { value: number; onChange: (volume: number) => void; disabled?: boolean; disabledReason?: string }) {
  const { t } = useTranslation('mmd');
  return <NumberField {...field} label={t('import.vocalVolume')} size="sm" unit="%" int min={0} max={VOCAL_VOLUME_MAX * 100} step={5} value={Math.round(value * 100)} onChange={(v) => onChange((v ?? 100) / 100)} />;
}
