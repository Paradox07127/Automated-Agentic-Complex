import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { StatusTag } from '../../ui';
import { DeckBar } from '../../ui/game';
import { PlayBar, type PlayModes } from '../../features/character/PlayBar';
import { useClock, type PlayClock } from './useMotions';
import styles from './Commit.module.css';

/** The speed, mode and progress of a play the page drives. */
interface Player {
  modes: PlayModes;
  onModes: (m: PlayModes) => void;
  /** 0–1 of the desktop play, the yellow line on the deck's top edge; null draws none. */
  progress: number | null;
  clock: PlayClock | null;
  /** The seek bar while it plays, in place of the modes. */
  transport: ReactNode;
}

interface CommitProps {
  offline: boolean;
  now: string | null;
  /** Why the preview cannot run; null when it can. */
  blocked: string | null;
  hidden?: boolean;
  onPlay: () => void;
  looping: boolean;
  onStop: () => void;
  /** Absent for her own motions, which agentd plays once at 1×. */
  player?: Player;
}

export function Commit({ player, ...p }: CommitProps) {
  const { t } = useTranslation('character');
  const progress = useClock(player?.clock) ?? player?.progress ?? null;
  const now = p.offline ? (
    <span className={styles.ro}>
      <StatusTag state="unreachable" label={t('commit.offline')} />
      <span className={styles.cap}>{t('commit.readOnly')}</span>
    </span>
  ) : p.now ? (
    <span title={p.now}>
      <Trans t={t} i18nKey="commit.selected" values={{ name: p.now }} components={{ b: <b /> }} />
    </span>
  ) : (
    t('commit.noSel')
  );
  const transport = player?.transport;
  return (
    <div className={styles.deck} data-commit="" data-switch="band">
      <DeckBar label={t('commit.preview')} now={now} progress={progress} looping={p.looping}>
        {transport}
        <PlayBar
          modes={transport ? undefined : player?.modes}
          onModes={player?.onModes}
          variant={player ? 'primary' : 'ghost'}
          label={p.hidden ? t('commit.showAndPreview') : t('commit.preview')}
          playing={p.looping}
          off={p.blocked}
          onPlay={p.onPlay}
          onStop={p.onStop}
        />
      </DeckBar>
    </div>
  );
}
