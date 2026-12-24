import { useTranslation } from 'react-i18next';
import type { ActionSpeed, MotionPlaylist } from '../../bridge';
import { Btn } from '../../ui';
import { GameSeg } from '../../ui/game';

export type PlayModes = Pick<MotionPlaylist, 'speed' | 'loop'>;
export const ONCE: PlayModes = { speed: 1, loop: 'off' };

const SPEEDS = ['0.5', '1', '2'].map((s) => ({ value: s, label: `${s}×` }));

interface PlayBarProps {
  /** Absent: it plays once at 1×. */
  modes?: PlayModes | undefined;
  onModes?: ((m: PlayModes) => void) | undefined;
  /** The modes cannot change either; they follow `off` when absent. */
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
          <GameSeg size={seg} label={t('character:commit.speed')} width={126} value={String(modes.speed)} options={SPEEDS} disabled={modesOff} onChange={(v) => onModes({ ...modes, speed: Number(v) as ActionSpeed })} />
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
