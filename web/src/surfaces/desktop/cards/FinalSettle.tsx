import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { useOverlayFocus } from '../../../ui/Dialog';
import type { SideView } from './model';
import type { Who } from './api';
import type { Seat } from './Settle';
import { Avatar } from './Avatar';
import { entryOf, GameKey, isExtra, ItemIcon, TableCard } from './art';
import { hud } from './gameUi';
import styles from './FinalSettle.module.css';
import panel from './panel.module.css';

/** The game's end as the game's final settle (终局结算), over the whole screen. */
export function FinalSettle({ me, faces, user, winner, rank, busy, onLobby, onAgain }: {
  me: SideView;
  faces: CardFaces | null;
  user: Seat;
  /** The game's winner; null for a tie. */
  winner: Who | null;
  rank: number | null;
  busy: boolean;
  onLobby: () => void;
  onAgain: () => void;
}) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const place = rank && rank > 1 ? 'second' : winner === null ? 'tie' : winner === 'user' ? 'first' : 'second';
  const result = rank === 4 ? 'fourth' : rank === 3 ? 'third' : place;
  return (
    <FinalResult title={t('final.game')} place={place} result={t(`final.${result}`)} {...{ user, busy, onLobby, onAgain }}>
      <section className={styles.block} aria-label={t('final.relics')}>
        <h3>{t('final.relics')}</h3>
        <ul className={styles.relics}>
          {me.relics.map((id) => (
            <li key={id} data-extra={isExtra(me.slotless_relics, id) || undefined} title={entryOf(art, 'relic', id)?.name}>
              <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />
            </li>
          ))}
        </ul>
      </section>
      <section className={styles.block} aria-label={t('final.cards')}>
        <h3>{t('final.cards')}</h3>
        <div className={styles.deck}>
          <span className={styles.count}>
            <b>{me.deck.length}</b>
            <img src={hud('icon_info_13')} alt="" draggable={false} />
          </span>
          <span className={styles.cards}>
            {me.deck.map((c, i) => (
              <span key={i}>
                <TableCard card={c} faces={faces} />
              </span>
            ))}
          </span>
        </div>
      </section>
    </FinalResult>
  );
}

export function FinalResult({ title, place, result, children, user, busy, onLobby, onAgain }: {
  title: string; place: 'first' | 'second' | 'tie'; result: string; children: ReactNode; user: Seat;
  busy: boolean; onLobby: () => void; onAgain: () => void;
}) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(ref, undefined);
  return (
    // The whole screen is the dialog: its keys sit at the screen's lower right, outside the card column.
    <div ref={ref} onKeyDown={trap} className={styles.scrim} role="dialog" aria-modal="true" aria-label={t('final.title')} data-region>
      <section className={styles.final}>
        <header className={styles.title}>
          <img src={hud('deco_card_game_hud_115')} alt="" draggable={false} />
          <h2>
            <span>{title}</span>
            <small>{t('final.title')}</small>
          </h2>
        </header>
        <div className={styles.rank} data-place={place}>
          <span>{t('final.rank')}</span>
          {place !== 'tie' && <img src={hud('deco_card_game_hud_136')} alt="" draggable={false} />}
          <b>{result}</b>
        </div>
        {children}
        <div className={styles.player}>
          <Avatar src={user.head} className={styles.avatar} />
          <span>{user.name}</span>
        </div>
      </section>
      <div className={styles.keys}>
        {([['lobby', onLobby, 'icon_settlement_5'], ['again', onAgain, 'deco_card_game_hud_158']] as const).map(([key, press, icon]) => (
          <span key={key} className={`${styles[key]} ${key === 'lobby' ? panel.dark : ''}`}>
            <GameKey label={t(`final.${key}`)} busy={busy} off={busy ? t('reason.busy') : null} onPress={press}>
              <img src={hud(icon)} alt="" draggable={false} />
            </GameKey>
          </span>
        ))}
      </div>
    </div>
  );
}
