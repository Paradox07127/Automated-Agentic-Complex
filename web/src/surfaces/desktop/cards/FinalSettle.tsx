import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { useOverlayFocus } from '../../../ui/Dialog';
import type { TableView } from './model';
import type { Who } from './api';
import type { Seat } from './Settle';
import { Avatar } from './Avatar';
import { entryOf, GameKey, isExtra, ItemIcon, TableCard } from './art';
import { hud } from './gameUi';
import styles from './FinalSettle.module.css';
import panel from './panel.module.css';

/** The game's end as the game's final settle (终局结算), over the whole screen. */
export function FinalSettle({ sides, faces, seats, winner, rank, places, busy, onLobby, onAgain }: {
  sides: NonNullable<TableView['sides']>;
  faces: CardFaces | null;
  seats: Record<Who, Seat>;
  /** The game's winner; null for a tie. */
  winner: Who | null;
  rank: number | null;
  places: Readonly<Record<string, number>>;
  busy: boolean;
  onLobby: () => void;
  onAgain: () => void;
}) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null, me = sides.user;
  const [ranking, setRanking] = useState(false);
  // The last two of a game still going have no place yet: they come first, by their HP.
  const ordered = Object.values(sides).sort((a, b) => (places[a.who] ?? 0) - (places[b.who] ?? 0) || b.hp - a.hp);
  const place = rank && rank > 1 ? 'second' : winner === null ? 'tie' : winner === 'user' ? 'first' : 'second';
  const result = rank === 4 ? 'fourth' : rank === 3 ? 'third' : place;
  return (
    <FinalResult title={t('final.game')} place={place} label={t('final.rank')} result={t(`final.${result}`)} {...{ busy, onLobby, onAgain }}
      players={ordered.map((s) => ({ ...seats[s.who], key: s.who, won: s.who === winner,
        note: s.hp ? <><i className={styles.carrot} />{s.hp}</> : t('settle.out') }))}
      onRanking={() => setRanking(true)} over={ranking && <Ranking sides={ordered} places={places} faces={faces} seats={seats} onClose={() => setRanking(false)} />}>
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

/** `players`: everyone at the table, each with how the game left them. */
export function FinalResult({ title, sub, place, label, result, children, players, busy, onLobby, onAgain, onRanking, over }: {
  title: string; sub?: string; place: 'first' | 'second' | 'tie'; label: string; result: string; children?: ReactNode;
  players: readonly (Seat & { key: string; won: boolean; note: ReactNode })[];
  busy: boolean; onLobby: () => void; onAgain: () => void;
  /** Opens 排名详情; `over`: what lies over the result, it or another. */
  onRanking?: () => void; over?: ReactNode;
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
            <small>{sub ?? t('final.title')}</small>
          </h2>
        </header>
        <div className={styles.rank} data-place={place}>
          <span>{label}</span>
          {place !== 'tie' && <img src={hud('deco_card_game_hud_136')} alt="" draggable={false} />}
          <b>{result}</b>
        </div>
        <ol className={styles.players}>
          {players.map((p) => <li key={p.key} data-won={p.won || undefined}>
            <Avatar src={p.head} className={styles.avatar} />
            <b title={p.name}>{p.name}</b>
            <span>{p.note}</span>
          </li>)}
        </ol>
        {children}
      </section>
      <div className={styles.keys}>
        {onRanking && <button type="button" className={`${styles.ranking} ${panel.dark}`} onClick={onRanking}>{t('final.ranking')}</button>}
        {([['lobby', onLobby, 'icon_settlement_5'], ['again', onAgain, 'bg_multiplayer_54']] as const).map(([key, press, icon]) => (
          <span key={key} className={`${styles[key]} ${key === 'lobby' ? panel.dark : ''}`}>
            <GameKey label={t(`final.${key}`)} busy={busy} off={busy ? t('reason.busy') : null} onPress={press}>
              <img src={hud(icon)} alt="" draggable={false} />
            </GameKey>
          </span>
        ))}
      </div>
      {over}
    </div>
  );
}

/** 排名详情 (cardgameblackjackfinalsettlerankpanel): a column a side with its place, blessings, deck and name. */
function Ranking({ sides, places, faces, seats, onClose }: {
  sides: readonly NonNullable<TableView['sides']>[Who][]; places: Readonly<Record<string, number>>;
  faces: CardFaces | null; seats: Record<Who, Seat>; onClose: () => void;
}) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLElement>(null);
  const trap = useOverlayFocus(ref, onClose);
  return (
    <section ref={ref} onKeyDown={trap} className={styles.rankingScrim} role="dialog" aria-modal="true" aria-label={t('final.ranking')}>
      <header>
        <img src={hud('icon_multiplayer_title_1')} alt="" draggable={false} />
        <h2>{t('final.game')}<small>{t('final.ranking')}</small></h2>
        <button type="button" aria-label={t('ddz.close')} title={t('ddz.close')} onClick={onClose}>
          <img src={hud('btn_common_return')} alt="" draggable={false} />
        </button>
      </header>
      <ol>
        {sides.map((s, i) => (
          <li key={s!.who} data-mine={s!.who === 'user' || undefined} style={{ animationDelay: `${i * 0.1}s` }}>
            <b className={styles.place}>{t('final.place', { n: places[s!.who] ?? 1 })}</b>
            {s!.who === 'user' && <img className={styles.corner} src={hud('icon_settlement_6')} alt="" draggable={false} />}
            <h3>{t('final.relics')}</h3>
            <ul className={styles.relics}>
              {s!.relics.map((id) => (
                <li key={id} title={entryOf(faces?.shop ?? null, 'relic', id)?.name}>
                  <ItemIcon entry={entryOf(faces?.shop ?? null, 'relic', id)} kind="relic" />
                </li>
              ))}
            </ul>
            <h3>{t('final.cards')} · {s!.deck.length}</h3>
            <div className={styles.rankingCards}>
              {s!.deck.map((c, at) => <span key={at}><TableCard card={c} faces={faces} /></span>)}
            </div>
            <footer>
              <Avatar src={seats[s!.who].head} className={styles.avatar} />
              <b>{seats[s!.who].name}</b>
            </footer>
          </li>
        ))}
      </ol>
    </section>
  );
}
