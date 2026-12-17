import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useScene } from '../../shell/scene';
import { Btn, Spinner } from '../../ui';
import type { WireGame, Who } from './api';
import { CardBack, CardFace, rankText } from './Card';
import { useCountdown } from './live';
import { tableView, type Key, type SideView, type TableView } from './model';
import styles from './Page.module.css';

export interface TableProps {
  game: WireGame | null;
  /** The key whose request is out; every other key waits. */
  busy?: Key | 'leave' | null;
  /** No snapshot yet: the centre shows a spinner (or `bar`'s failure) instead of keys. */
  pending?: boolean;
  /** A bar over the table (the failed first read). */
  bar?: ReactNode;
  onPress: (key: Key) => void;
  onLeave: () => void;
}

/** The character's hand at the top, the user's at the bottom, the round, what happened and the keys between; the right part is
 *  the character's seat, left empty for the scene behind the page. Over a room scene the seat is on her side of the picture. */
export function Table({ game, busy = null, pending, bar, onPress, onLeave }: TableProps) {
  const { t } = useTranslation('play');
  const v = tableView(game);
  const left = useCountdown(game);
  const scene = useScene();
  return (
    <div className={styles.page} data-page="play" data-phase={v.phase} data-scene={scene?.side}>
      <div className={styles.stage} data-stage="" aria-hidden="true" />
      <section className={styles.table} aria-label={t('aria.table')}>
        {bar}
        <Side who="character" view={v} />
        <Center v={v} left={left} busy={busy} pending={pending} onPress={onPress} />
        <Side who="user" view={v} />
        <div className={styles.foot}>
          {v.leave && (
            <Btn variant="text" size="sm" disabled={busy != null} disabledReason={t('reason.busy')} loading={busy === 'leave'} onClick={onLeave}>
              {t('key.leave')}
            </Btn>
          )}
        </div>
      </section>
      <div className={styles.seat} data-seat="character" aria-hidden="true" />
    </div>
  );
}

function Center({ v, left, busy, pending, onPress }: { v: TableView; left: number | null; busy: Key | 'leave' | null; pending: boolean | undefined; onPress: (key: Key) => void }) {
  const { t } = useTranslation('play');
  const playing = v.phase === 'turn' || v.phase === 'wait';
  return (
    <div className={styles.center}>
      {v.phase !== 'none' && (
        <div className={styles.round}>
          <span>{t('round', { round: v.round })}</span>
          {playing && <span className={styles.stake}>{t('stake', { n: v.stake })}</span>}
          {v.phase === 'turn' && left != null && (
            <span className={styles.clock} data-warn={left < 5 || undefined} role="timer">
              {t('countdown', { n: left })}
            </span>
          )}
        </div>
      )}
      {pending ? (
        <div className={styles.line}>
          <Spinner />
        </div>
      ) : (
        <div className={styles.line}>
          <p className={styles.status} role="status" data-status={v.status}>
            {t(`status.${v.status}`, { n: v.loss })}
          </p>
          <div className={styles.keys}>
            {v.keys.map((k, i) => (
              <Btn
                key={k.key}
                variant={v.phase === 'turn' ? 'ghost' : i === 0 ? 'primary' : 'ghost'}
                size="lg"
                disabled={!k.enabled || (busy != null && busy !== k.key)}
                disabledReason={busy != null ? t('reason.busy') : t('reason.notNow')}
                loading={busy === k.key}
                onClick={() => onPress(k.key)}
              >
                {t(`key.${k.key}`)}
              </Btn>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Side({ who, view }: { who: Who; view: TableView }) {
  const { t } = useTranslation('play');
  const s = view.sides?.[who];
  const name = t(`side.${who}`);
  return (
    <section className={styles.side} data-who={who} aria-label={s ? t('aria.side', { name, points: s.points }) : name}>
      <div className={styles.head}>
        <span className={styles.name}>{name}</span>
        {s?.dealer && <span className={styles.dealer}>{t('dealer')}</span>}
        {s && <Hp side={s} max={view.maxHp} />}
      </div>
      <div className={styles.felt}>
        <div className={styles.deck} aria-hidden="true">
          <CardBack />
          <CardBack />
          <CardBack />
        </div>
        <Hand side={s} who={who} round={view.round} />
        {s && (
          <div className={styles.score}>
            <span className={styles.points} data-over={s.points > s.cap || undefined}>
              <b>{s.points}</b>
              <span aria-hidden="true">/{s.cap}</span>
            </span>
            {s.marks.map((m) => (
              <span key={m} className={styles.mark} data-mark={m}>
                {t(`mark.${m}`)}
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Hand({ side, who, round }: { side: SideView | undefined; who: Who; round: number }) {
  const { t } = useTranslation('play');
  const cards = side?.cards ?? [];
  const first = cards.length - (side?.fresh ?? 0);
  return (
    <ol className={styles.hand} aria-label={t(who === 'user' ? 'aria.handUser' : 'aria.handCharacter')}>
      {cards.map((c, i) => (
        <li key={`${round}-${i}`} className={styles.slot} data-fresh={i >= first || undefined} style={{ '--n': i - first } as CSSProperties}>
          <span className={styles.flip}>
            <span className={styles.front}>
              <CardFace card={c} label={t('aria.card', { suit: t(`suit.${c.suit}`), rank: rankText(c.rank) })} />
            </span>
            <span className={styles.rear} aria-hidden="true">
              <CardBack />
            </span>
          </span>
        </li>
      ))}
      {cards.length === 0 && <li className={styles.empty} aria-hidden="true" />}
    </ol>
  );
}

function Hp({ side, max }: { side: SideView; max: number }) {
  const { t } = useTranslation('play');
  const keep = side.hp - side.atStake;
  const cell = (i: number) => (i < keep ? 'on' : i < side.hp ? 'stake' : i < side.hp + side.lost ? 'lost' : 'off');
  return (
    <div className={styles.hp} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={side.hp} aria-label={t('aria.hp', { hp: side.hp, max })}>
      <span className={styles.cells} aria-hidden="true">
        {Array.from({ length: max }, (_, i) => (
          <i key={i} data-cell={cell(i)} />
        ))}
      </span>
      <span className={styles.hpNum} aria-hidden="true">
        {side.hp}/{max}
      </span>
    </div>
  );
}
