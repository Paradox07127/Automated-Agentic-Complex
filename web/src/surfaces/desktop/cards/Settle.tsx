// The settled round as the game's round summary (N轮点数小结): a row per seat on the game's default name card that comes in one
// after another, with the points the settle counted (the extra points added on their bubble), the seat's head, name and carrots
// with what this round took or a thumbs-up, the hand it ended with at 0.42 and the gold it brought, or the bust or elimination
// block; at the bottom what comes next with agentd's last seconds of it. Rows that did not bust come first, then the busts,
// then the eliminated, each by points.
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { SideView, TableView } from './model';
import { Avatar } from './Avatar';
import { TableCard } from './art';
import { hud } from './gameUi';
import styles from './Settle.module.css';

export interface Seat {
  name: string;
  head?: string | undefined;
  /** Her portrait under her player card in the info panel; none for the user. */
  theme?: string | undefined;
}

const bust = (s: SideView) => s.marks.includes('bust');
/** What the settle counts: the points and the extra points, unless the side went bust. */
const settled = (s: SideView) => (bust(s) ? s.points : s.points + s.extra);
/** Out of the game: no carrots left. Out before this round when this round took none. */
const out = (s: SideView) => s.hp <= 0;
const outBefore = (s: SideView) => out(s) && s.lost === 0;
const group = (s: SideView) => (outBefore(s) ? 2 : bust(s) ? 1 : 0);
/** The game's name card a player has not chosen one (business_card_topic_normal_2), under every row. */
const THEME = 'business_card_topic_normal_2';

/** `next`: the shop or the game's end comes after it; `left` the whole seconds until then, from agentd; `count` the last
 *  seconds, which the bottom counts down as the game does once the rows have played. */
export function Settle({ view, faces, seats, next, left, count }: {
  view: TableView;
  faces: CardFaces | null;
  seats: Record<SideView['who'], Seat>;
  next: 'shop' | 'over' | null;
  left: number | null;
  count: number | null;
}) {
  const { t } = useTranslation('play');
  if (!view.sides) return null;
  const rows = [view.sides.user, view.sides.character].sort((a, b) => group(a) - group(b) || settled(b) - settled(a));
  const title = t('settle.title', { round: view.round });
  const counting = next != null && left != null && count != null && left <= Math.ceil(count);
  return (
    <section className={styles.summary} aria-label={title} data-next={next ?? undefined}>
      <header className={styles.bar}>
        <h2>{title}</h2>
        <span className={styles.blocks} aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </span>
        <img className={styles.glyphs} src={hud('deco_settlement_6')} alt="" draggable={false} />
      </header>
      <div className={styles.body}>
        <p className={styles.head} aria-hidden="true">
          <span>{t('settle.point')}</span>
          <span>{t('settle.pattern')}</span>
        </p>
        <ol>
          {rows.map((s, i) => (
            <Row key={s.who} s={s} i={i} seat={seats[s.who]} maxHp={view.maxHp} faces={faces} />
          ))}
        </ol>
      </div>
      {counting && (
        <footer className={styles.phase} data-next={next}>
          {/* The game shows the whole seconds under the time left: 3 to 0. */}
          <b className={styles.phaseCount}>{Math.max(0, left - 1)}</b>
          <span>{t(next === 'shop' ? 'settle.toShop' : 'settle.over')}</span>
        </footer>
      )}
    </section>
  );
}

function Row({ s, i, seat, maxHp, faces }: { s: SideView; i: number; seat: Seat; maxHp: number; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const state = outBefore(s) ? 'outBefore' : out(s) ? (bust(s) ? 'bustOut' : 'out') : bust(s) ? 'bust' : 'normal';
  const extra = !bust(s) && !outBefore(s) && s.extra > 0 ? s.extra : 0;
  return (
    <li className={styles.row} data-who={s.who} data-state={state} data-depth="" style={{ '--i': i } as CSSProperties}>
      <span className={styles.theme} data-layer="theme" style={{ backgroundImage: `url("${hud(THEME)}")` }} aria-hidden="true" />
      <span className={styles.points} data-extra={extra > 0 || undefined}>
        {outBefore(s) ? (
          <b>—</b>
        ) : (
          <>
            {extra > 0 && (
              <b className={styles.from} aria-hidden="true">
                {s.points}
              </b>
            )}
            <b className={styles.to}>{settled(s)}</b>
          </>
        )}
      </span>
      {extra > 0 && (
        <span className={styles.extra} data-layer="extra">
          <span>{t('settle.extra')}</span>
          <b>+{extra}</b>
        </span>
      )}
      <Avatar src={seat.head} className={styles.avatar} />
      <span className={styles.who}>
        <span className={styles.name}>
          <img src={hud(s.who === 'user' ? 'icon_info_02' : 'icon_info_05')} alt="" draggable={false} />
          <span title={seat.name}>{seat.name}</span>
        </span>
        <span className={styles.hp} role="img" aria-label={t('aria.hp', { hp: s.hp, max: maxHp })}>
          <span className={styles.carrots} aria-hidden="true">
            {Array.from({ length: maxHp }, (_, k) => (
              <i key={k} data-cell={k < s.hp ? 'on' : k < s.hp + s.lost ? 'lost' : 'off'} />
            ))}
          </span>
          <b aria-hidden="true">{s.hp}</b>
          <small aria-hidden="true">/{maxHp}</small>
        </span>
        {!outBefore(s) &&
          (s.lost > 0 ? (
            <span className={styles.delta} data-delta="lost">
              {t('settle.hp', { n: s.lost })}
              <img src={hud('icon_settlement_9')} alt="" draggable={false} />
            </span>
          ) : (
            <span className={styles.delta} data-delta="kept" role="img" aria-label={t('settle.kept')}>
              <img src={hud('icon_settlement_10')} alt="" draggable={false} />
              <img src={hud('icon_settlement_8')} alt="" draggable={false} />
            </span>
          ))}
      </span>
      <span className={styles.hand} aria-label={t(s.who === 'user' ? 'aria.handUser' : 'aria.handCharacter')}>
        {s.cards.map((c, k) => (
          <span key={k}>
            <TableCard card={c} faces={faces} />
          </span>
        ))}
      </span>
      <span className={styles.end}>
        {state === 'normal' && s.gold != null && (
          <span className={styles.gold}>
            <img src={hud('icon_shopmain_15')} alt="" draggable={false} />
            <b>{s.goldDelta >= 0 ? t('settle.gold', { n: s.goldDelta }) : s.goldDelta}</b>
          </span>
        )}
        {(state === 'bust' || state === 'bustOut') && (
          <span className={styles.block} data-block="bust">
            <span>{t('mark.bust')}</span>
            <img src={hud('deco_card_game_hud_254')} alt="" draggable={false} />
          </span>
        )}
        {(state === 'out' || state === 'bustOut') && (
          <span className={styles.block} data-block="out">
            <span>{t('settle.out')}</span>
          </span>
        )}
        {state === 'outBefore' && (
          <span className={styles.block} data-block="outBefore">
            <span>{t('settle.outAlready')}</span>
          </span>
        )}
      </span>
    </li>
  );
}
