import { useTranslation } from 'react-i18next';
import { SPEED_MAX, SPEED_MIN } from '../../../../protocol/ui-bridge/motion.mts';
import type { MotionPlaylist } from '../../bridge';
import { Btn, Slider } from '../../ui';
import { GameSeg } from '../../ui/game';
import styles from './PlayBar.module.css';

export type PlayModes = Pick<MotionPlaylist, 'speed' | 'loop'>;
export const ONCE: PlayModes = { speed: 1, loop: 'off' };

interface PlayBarProps {
  /** Absent: it plays once at 1×. */
  modes?: PlayModes | undefined;
  onModes?: ((m: PlayModes) => void) | undefined;
  /** The repeat cannot change either; it follows `off` when absent. */
  modesOff?: boolean;
  /** It plays a list, which can also repeat as a whole. */
  list?: boolean;
  label: string;
  stopLabel?: string;
  playing: boolean;
  /** Why it cannot play now; null when it can. */
  off: string | null;
  variant?: 'primary' | 'ghost';
  size?: 'deck' | 'sm';
  onPlay: () => void;
  onStop: () => void;
}

/** Speed, repeat and the one key that plays on the desktop and stops it; the caller's bar lays them out. */
export function PlayBar({ modes, onModes, list, label, stopLabel, playing, off, modesOff = off != null || playing, variant = 'ghost', size = 'deck', onPlay, onStop }: PlayBarProps) {
  const { t } = useTranslation(['character', 'mmd', 'common']);
  const seg = size === 'sm' ? 'sm' : 'md';
  return (
    <>
      {modes && onModes && (
        <>
          <span className={styles.speed}>
            <Slider label={t('character:commit.speed')} min={SPEED_MIN} max={SPEED_MAX} step={0.05} defaultValue={1} unit="×" value={modes.speed} disabled={off != null && !playing} onChange={(speed) => onModes({ ...modes, speed })} />
          </span>
          <GameSeg
            size={seg}
            label={t('character:commit.mode')}
            width={list ? 'auto' : 96}
            value={modes.loop}
            options={
              list
                ? [
                    { value: 'off', label: t('mmd:setlist.noLoop') },
                    { value: 'one', label: t('mmd:setlist.one') },
                    { value: 'all', label: t('mmd:setlist.all') },
                    { value: 'shuffle', label: t('mmd:setlist.shuffle') },
                  ]
                : [
                    { value: 'off', label: t('character:commit.once') },
                    { value: 'one', label: t('character:commit.loop') },
                  ]
            }
            disabled={modesOff}
            onChange={(v) => onModes({ ...modes, loop: v as PlayModes['loop'] })}
          />
        </>
      )}
      {playing ? (
        <Btn variant={variant === 'primary' ? 'secondary' : variant} size={size} tail={size === 'deck' && 'stop'} onClick={onStop}>
          {stopLabel ?? t('common:actions.stop')}
        </Btn>
      ) : (
        <Btn variant={variant} size={size} tail={size === 'deck' && 'chev'} disabled={off != null} disabledReason={off ?? ''} onClick={onPlay}>
          {label}
        </Btn>
      )}
    </>
  );
}
