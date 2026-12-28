import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdMedia } from '../../../../protocol/ui-bridge/motion.mts';
import type { MmdEntry } from '../../bridge';
import { Btn } from '../../ui';
import { Pop } from '../../ui/game';
import { hasVocal, NONE, offsetOf, soundFault, Tracks, type Sound } from './Tracks';
import styles from './ImportDialog.module.css';

/** `file` is `mmd.pickMedia`'s; none for what the dance has already. */
interface Choice { name: string; file?: string }

interface MediaDialogProps {
  entry: MmdEntry;
  onSave: (media: MmdMedia) => void;
  onCancel: () => void;
  onPick: () => Promise<Required<Choice> | null>;
}

const soundOf = ({ bgm, vocal }: MmdEntry): Sound => ({
  audio: bgm ? '0' : NONE, offset: String(bgm?.offsetS ?? ''), apart: vocal !== null, voice: vocal ? '0' : NONE, voiceOffset: String(vocal?.offsetS ?? ''), volume: vocal?.volume ?? 1,
});

export function MediaDialog({ entry, onSave, onCancel, onPick }: MediaDialogProps) {
  const { t } = useTranslation(['mmd', 'common']);
  const [sound, setSound] = useState(() => soundOf(entry));
  const [picked, setPicked] = useState<Choice[]>([]);
  const of = (had: { name: string } | null): Choice[] => [...(had ? [{ name: had.name }] : []), ...picked];
  const audio = of(entry.bgm), voices = of(entry.vocal);
  const why = soundFault(sound);
  const change = (to: Partial<Sound>) => setSound((s) => ({ ...s, ...to }));
  const pick = async (track: 'audio' | 'voice') => {
    const file = await onPick();
    if (file === null) return;
    setPicked((all) => [...all, file]);
    change({ [track]: String((track === 'audio' ? audio : voices).length) });
  };
  const track = (files: Choice[], at: string, offset: string) => {
    const { file } = files[Number(at)]!;
    return { ...(file !== undefined && { file }), offsetS: offsetOf(offset) ?? 0 };
  };
  const save = () => {
    if (sound.audio !== NONE) {
      onSave({
        bgm: track(audio, sound.audio, sound.offset),
        vocal: hasVocal(sound) ? { ...track(voices, sound.voice, sound.voiceOffset), volume: sound.volume } : null,
      });
    } else if (entry.bgm) onSave({ bgm: null });
    else onCancel();
  };
  return (
    <Pop
      open
      title={t('inspector.changeAudio')}
      width={540}
      onClose={onCancel}
      keepOnScrim
      actions={
        <>
          <Btn onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
          <Btn variant="primary" disabled={why != null} disabledReason={why ?? undefined} onClick={save}>
            {t('common:actions.save')}
          </Btn>
        </>
      }
    >
      <div className={styles.media} data-mmd-media={entry.id}>
        <Tracks sound={sound} audio={audio} voices={voices} onChange={change} onPick={(track) => void pick(track)} />
      </div>
    </Pop>
  );
}
