// The game's end as the game's final settle (终局结算): the game's name, the user's rank, the blessings and the deck they
// ended with, their player card, and 前往大厅 (leave the table) and 再来一局 (a new game) at the lower right.
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { useOverlayFocus } from '../../../ui/Dialog';
import type { TableView } from './model';
import type { Seat } from './Settle';
import { Avatar } from './Avatar';
import { entryOf, isExtra, ItemIcon, TableCard } from './art';
import { hud } from './gameUi';
import styles from './FinalSettle.module.css';

export function FinalSettle({ view, faces, user, winner, busy, onLobby, onAgain }: {
  view: TableView;
  faces: CardFaces | null;
  user: Seat;
  /** The game's winner; null for a tie. */
  winner: 'user' | 'character' | null;
  busy: boolean;
  onLobby: () => void;
  onAgain: () => void;
}) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(ref, undefined);
  const me = view.sides?.user;
  if (!me) return null;
  const art = faces?.shop ?? null;
  const place = winner === null ? 'tie' : winner === 'character' ? 'second' : 'first';
  return (
    // The whole screen is the dialog: its keys sit at the screen's lower right, outside the card column.
    <div ref={ref} onKeyDown={trap} className={styles.scrim} role="dialog" aria-modal="true" aria-label={t('final.title')} data-region>
      <section className={styles.final}>
        <header className={styles.title}>
          <img src={hud('deco_card_game_hud_115')} alt="" draggable={false} />
          <h2>
            <span>{t('final.game')}</span>
            <small>{t('final.title')}</small>
          </h2>
        </header>
        <div className={styles.rank} data-place={place}>
          <span>{t('final.rank')}</span>
          {place !== 'tie' && <img src={hud('deco_card_game_hud_136')} alt="" draggable={false} />}
          <b>{t(`final.${place}`)}</b>
        </div>
        <section className={styles.block} aria-label={t('final.relics')}>
          <h3>{t('final.relics')}</h3>
          <ul className={styles.relics}>
            {me.relics.map((id) => (
              <li key={id} data-extra={isExtra(me.slotless, id) || undefined} title={entryOf(art, 'relic', id)?.name}>
                <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />
              </li>
            ))}
          </ul>
        </section>
        <section className={styles.block} aria-label={t('final.cards')}>
          <h3>{t('final.cards')}</h3>
          <div className={styles.deck}>
            <span className={styles.count}>
              <b>{me.deckCount}</b>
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
        <div className={styles.player}>
          <Avatar src={user.head} className={styles.avatar} />
          <span>{user.name}</span>
        </div>
      </section>
      <div className={styles.keys}>
        <span className={styles.lobby}>
          <button type="button" disabled={busy} aria-busy={busy || undefined} title={busy ? t('reason.busy') : undefined} onClick={onLobby}>
            <img src={hud('icon_settlement_5')} alt="" draggable={false} />
            <span>{t('final.lobby')}</span>
          </button>
        </span>
        <span className={styles.again}>
          <button type="button" disabled={busy} aria-busy={busy || undefined} title={busy ? t('reason.busy') : undefined} onClick={onAgain}>
            <img src={hud('deco_card_game_hud_158')} alt="" draggable={false} />
            <span>{t('final.again')}</span>
          </button>
        </span>
      </div>
    </div>
  );
}
