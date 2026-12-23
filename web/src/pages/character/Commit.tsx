import { Fragment, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Btn, StatusTag } from '../../ui';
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
  /** Why 撤销 and 保存 are off (切换中); null when they are not. */
  lock: string | null;
  changes: Array<{ label: string; on: boolean }>;
  saving: boolean;
  onUndo: () => void;
  onSave: () => void;
  now?: string | null;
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
  const { t } = useTranslation(['character', 'common']);
  const progress = useClock(player?.clock) ?? player?.progress ?? null;
  const n = p.changes.length;
  const lock = { disabled: p.lock != null, disabledReason: p.lock ?? undefined };
  const now = p.offline ? (
    <span className={styles.ro}>
      <StatusTag state="unreachable" label={t('commit.offline')} />
      <span className={styles.cap}>{t('commit.readOnly')}</span>
    </span>
  ) : n > 0 ? (
    <span className={styles.st} title={p.changes.map((c) => `${c.label} ${c.on ? t('commit.toOn') : t('commit.toOff')}`).join(' │ ')}>
      <Trans t={t} i18nKey="commit.changed" count={n} components={{ num: <b className={styles.n} /> }} />
      <span className={styles.l}>
        {p.changes.map((c, i) => (
          <Fragment key={c.label + i}>
            {i > 0 && ' │ '}
            <b>{c.label}</b> {c.on ? t('commit.toOn') : t('commit.toOff')}
          </Fragment>
        ))}
      </span>
    </span>
  ) : p.now ? (
    <span title={p.now}>
      <Trans t={t} i18nKey="commit.selected" values={{ name: p.now }} components={{ b: <b /> }} />
    </span>
  ) : (
    t('commit.noSel')
  );
  const saving = n > 0 && !p.offline;
  const transport = saving ? null : player?.transport;
  return (
    <div className={styles.deck} data-commit="" data-switch="band">
      <DeckBar label={t('commit.preview')} now={now} progress={progress} looping={p.looping}>
        {saving && (
          <>
            <Btn size="sm" {...lock} onClick={p.onUndo}>
              {t('common:actions.undo')}
            </Btn>
            <Btn variant="primary" size="deck" loading={p.saving} {...lock} onClick={p.onSave}>
              {t('common:actions.save')}
            </Btn>
          </>
        )}
        {transport}
        <PlayBar
          modes={saving || transport ? undefined : player?.modes}
          onModes={player?.onModes}
          variant={!player || saving ? 'ghost' : 'primary'}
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
