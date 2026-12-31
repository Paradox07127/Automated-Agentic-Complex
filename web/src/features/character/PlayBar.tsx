import { useTranslation } from 'react-i18next';
import { SPEED_MAX, SPEED_MIN } from '../../../../protocol/ui-bridge/motion.mts';
import { Btn, Slider } from '../../ui';
import { GameSeg } from '../../ui/game';
import styles from './PlayBar.module.css';

export interface PlayModes { speed: number; loop: 'off' | 'one' }
export const ONCE: PlayModes = { speed: 1, loop: 'off' };

interface PlayBarProps {
  /** Absent: it plays once at 1×. */
  modes?: PlayModes | undefined;
  onModes?: ((m: PlayModes) => void) | undefined;
  label: string;
  playing: boolean;
  /** Why it cannot play now; null when it can. */
  off: string | null;
  variant?: 'primary' | 'ghost';
  onPlay: () => void;
  onStop: () => void;
}

/** Speed, repeat and the one key that plays on the desktop and stops it; the caller's bar lays them out. */
export function PlayBar({ modes, onModes, label, playing, off, variant = 'ghost', onPlay, onStop }: PlayBarProps) {
  const { t } = useTranslation(['character', 'common']);
  return (
    <>
      {modes && onModes && (
        <>
          <span className={styles.speed}>
            <Slider label={t('character:commit.speed')} min={SPEED_MIN} max={SPEED_MAX} step={0.05} defaultValue={1} unit="×" value={modes.speed} disabled={off != null && !playing} disabledReason={off ?? undefined} onChange={(speed) => onModes({ ...modes, speed })} />
          </span>
          <GameSeg
            size="md"
            label={t('character:commit.mode')}
            width={96}
            value={modes.loop}
            options={[
              { value: 'off', label: t('character:commit.once') },
              { value: 'one', label: t('character:commit.loop') },
            ]}
            disabled={off != null || playing}
            disabledReason={playing ? t('character:commit.whilePlaying') : off ?? undefined}
            onChange={(v) => onModes({ ...modes, loop: v as PlayModes['loop'] })}
          />
        </>
      )}
      {playing ? (
        <Btn variant={variant === 'primary' ? 'secondary' : variant} size="deck" tail="stop" onClick={onStop}>
          {t('common:actions.stop')}
        </Btn>
      ) : (
        <Btn variant={variant} size="deck" tail="chev" disabled={off != null} disabledReason={off ?? ''} onClick={onPlay}>
          {label}
        </Btn>
      )}
    </>
  );
}
