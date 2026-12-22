// A seat's player info (玩家信息), opened from its name plate as the game's TAB panel: the player card and, in the cyan block,
// carrots, gold, points in their ring over the cap and extra points with the settle's rule; at the right three tabs, the
// blessings (regular over the slots, extra ones counted apart), the hand, and the deck by suit with what this round drew and
// threw away. Both seats' are public, as in the game.
import { useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { useOverlayFocus } from '../../../ui/Dialog';
import type { Suit } from './api';
import type { SideView } from './model';
import type { Seat } from './Settle';
import { roundMarks } from './shop';
import { Avatar } from './Avatar';
import { Coin, entryOf, isExtra, ItemIcon, SuitFigure, TableCard } from './art';
import { hud } from './gameUi';
import styles from './Info.module.css';

export type Tab = 'relics' | 'hand' | 'deck';
const TABS: readonly Tab[] = ['relics', 'hand', 'deck'];
const TAB_ICON: Readonly<Record<Tab, string>> = { relics: 'icon_info_10', hand: 'icon_info_24', deck: 'icon_settlement_1' };
/** The deck tab's rows in the game's order. */
const SUIT_ROWS: readonly Suit[] = ['spades', 'diamonds', 'clubs', 'hearts'];

export function InfoPanel({ side, seat, maxHp, faces, initialTab = 'relics', onClose }: {
  side: SideView; seat: Seat; maxHp: number; faces: CardFaces | null; initialTab?: Tab; onClose: () => void;
}) {
  const { t } = useTranslation('play');
  const [tab, setTab] = useState<Tab>(initialTab);
  const ref = useRef<HTMLElement>(null);
  const trap = useOverlayFocus(ref, onClose);
  const art = faces?.shop ?? null;
  const regular = side.relics.filter((id) => !isExtra(side.slotless, id));
  const extra = side.relics.length - regular.length;
  const ring = Math.max(0, Math.min(1, side.cap > 0 ? side.points / side.cap : 0));
  return (
    // The panel covers the scrim: a click on neither its controls nor its content closes it.
    <div className={styles.scrim} data-region onClick={(e) => (e.target === e.currentTarget || e.target === ref.current) && onClose()}>
      <section ref={ref} onKeyDown={trap} className={styles.info} role="dialog" aria-modal="true" aria-label={t('info.label', { name: seat.name })}>
        <p className={styles.heading}>{t('info.title')}</p>
        <span className={styles.close}>
          <button type="button" aria-label={t('info.close')} onClick={onClose}>
            <img src={hud('bg_shopmain_add_2')} alt="" draggable={false} />
          </button>
        </span>
        <aside className={styles.side}>
          <header className={styles.card}>
            {seat.theme && <span className={styles.theme} style={{ backgroundImage: `url("${seat.theme}")` }} aria-hidden="true" />}
            <Avatar src={seat.head} className={styles.avatar} />
            <img className={styles.badge} src={hud(side.who === 'user' ? 'icon_info_02' : 'icon_info_05')} alt="" draggable={false} />
            <b>{seat.name}</b>
          </header>
          <div className={styles.block}>
            <dl>
              <div data-cell="hp">
                <dt>{t('info.hp')}</dt>
                <dd>
                  <b>{side.hp}</b>/{maxHp}
                </dd>
                <dd className={styles.carrots} aria-hidden="true">
                  {Array.from({ length: maxHp }, (_, i) => (
                    <i key={i} data-on={i < side.hp || undefined} />
                  ))}
                </dd>
              </div>
              <div data-cell="gold">
                <dt>{t('info.gold')}</dt>
                <dd>
                  <b>{side.gold ?? 0}</b>
                  <Coin />
                </dd>
              </div>
              <div data-cell="points">
                <dt>{t('info.points')}</dt>
                <dd className={styles.ring} style={{ '--ring': `${ring * 360}deg` } as CSSProperties}>
                  <b>{side.points}</b>
                  <small>
                    /{side.cap} {t('info.cap')}
                  </small>
                </dd>
              </div>
              <div data-cell="extra">
                <dt>{t('info.extra')}</dt>
                <dd className={styles.tag}>
                  <b>+{side.extra}</b>
                </dd>
              </div>
            </dl>
            <p>{t('info.rule')}</p>
            <footer className={styles.self} aria-hidden="true">
              <img src={hud('icon_settlement_7')} alt="" draggable={false} />
              <span>{t(side.who === 'user' ? 'info.selfTag' : 'info.aiTag')}</span>
            </footer>
          </div>
        </aside>
        <div className={styles.main}>
          <div className={styles.tabs} role="tablist">
            {TABS.map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
                <img src={hud(TAB_ICON[k])} alt="" draggable={false} />
                <span>{t(`info.${k}`)}</span>
              </button>
            ))}
          </div>
          <div key={tab} className={styles.page} role="tabpanel">
            {tab === 'relics' && (
              <>
                <p className={styles.chips}>
                  <span>
                    <img src={hud('icon_info_10')} alt="" draggable={false} />
                    {t('info.slots', { n: regular.length, max: side.relicSlots })}
                  </span>
                  {extra > 0 && (
                    <span>
                      <img src={hud('icon_shopmain_16')} alt="" draggable={false} />
                      {t('info.extraSlots', { n: extra })}
                    </span>
                  )}
                </p>
                {side.relics.length === 0 ? (
                  <p className={styles.none}>{t('info.noRelics')}</p>
                ) : (
                  <ul className={styles.relics}>
                    {side.relics.map((id) => {
                      const e = entryOf(art, 'relic', id);
                      return (
                        <li key={id}>
                          <span className={styles.relicIcon}>
                            <ItemIcon entry={e} kind="relic" />
                          </span>
                          <span>
                            <b>
                              {isExtra(side.slotless, id) &&<img src={hud('icon_shopmain_16')} alt={t('shop.extraRelic')} draggable={false} />}
                              {e?.name ?? t('shop.kind.relic')}
                            </b>
                            {e?.desc && <span>{e.desc}</span>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
            {tab === 'hand' && (
              <>
                <p className={styles.chips}>
                  <span>{t('info.handNow')}</span>
                </p>
                {side.cards.length === 0 ? (
                  <p className={styles.none}>{t('info.noHand')}</p>
                ) : (
                  <div className={styles.hand}>
                    {side.cards.map((c, i) => (
                      <span key={i}>
                        <TableCard card={c} faces={faces} />
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
            {tab === 'deck' && <Deck side={side} faces={faces} />}
          </div>
        </div>
      </section>
    </div>
  );
}

/** The deck tab: the total, then a row per suit with its figure, its count and its cards, the ones this round drew under the
 *  game's hand and the ones it threw away under its bin; the legend under them. */
function Deck({ side, faces }: { side: SideView; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const thrownKnown = side.pile != null;
  return (
    <>
      <p className={styles.chips}>
        <span>
          <img src={hud('icon_info_13')} alt="" draggable={false} />
          {t('info.deckCount', { n: side.deckCount })}
        </span>
      </p>
      <ul className={styles.suits}>
        {SUIT_ROWS.map((suit) => {
          const cards = side.deck.filter((c) => c.suit === suit).sort((a, b) => a.rank - b.rank);
          const marks = roundMarks(cards, side.cards, side.pile);
          const temp = cards.filter((c) => c.temp).length;
          return (
            <li key={suit} data-suit={suit}>
              <span className={styles.suitHead}>
                <SuitFigure suit={suit} label={t(`suit.${suit}`)} />
                <b>{cards.length}</b>
              </span>
              <span className={styles.row}>
                {cards.map((c, i) => (
                  <span key={i} data-mark={marks[i] ?? undefined} data-temp={c.temp || undefined}>
                    <TableCard card={c} faces={faces} />
                    {marks[i] && <img src={hud(marks[i] === 'drawn' ? 'icon_info_24' : 'icon_info_17')} alt={t(marks[i] === 'drawn' ? 'info.drawn' : 'info.thrown')} draggable={false} />}
                  </span>
                ))}
              </span>
              {temp > 0 && <small>{t('info.temp', { n: temp })}</small>}
            </li>
          );
        })}
      </ul>
      <p className={styles.legend}>
        <span>
          <img src={hud('icon_info_24')} alt="" draggable={false} />
          {t('info.drawn')}
        </span>
        {thrownKnown && (
          <span>
            <img src={hud('icon_info_17')} alt="" draggable={false} />
            {t('info.thrown')}
          </span>
        )}
      </p>
    </>
  );
}
