// The settled round, as the game's round summary: a row per seat, higher points first, with the points the settle counted,
// the seat's HP and what this round took, the hand it ended with and the gold it brought; under them, that the shop comes next.
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { SideView, TableView } from '../../../pages/play/model';
import { CharacterArt } from '../../../ui';
import { Coin, TableCard } from './art';
import styles from './Panels.module.css';

/** What the settle counts: the points and the extra points, unless the side went bust. */
const settled = (s: SideView) => (s.marks.includes('bust') ? s.points : s.points + s.extra);
/** The order of the rows: a bust below any count. */
const score = (s: SideView) => (s.marks.includes('bust') ? -1 : settled(s));

export function Settle({ view, faces, her, shopNext }: { view: TableView; faces: CardFaces | null; her: { name: string; head?: string | undefined }; shopNext: boolean }) {
  const { t } = useTranslation('play');
  if (!view.sides) return null;
  const rows = [view.sides.user, view.sides.character].sort((a, b) => score(b) - score(a));
  return (
    <section className={styles.settle} aria-label={t('settle.title', { round: view.round })}>
      <h2>{t('settle.title', { round: view.round })}</h2>
      <ol>
        {rows.map((s) => {
          const name = s.who === 'user' ? t('side.user') : her.name;
          return (
            <li key={s.who} data-who={s.who} data-lost={s.lost > 0 || undefined}>
              <b className={styles.settlePoints} data-bust={s.marks.includes('bust') || undefined}>
                {settled(s)}
              </b>
              <span className={styles.settleHead}>
                {s.who === 'character' ? <CharacterArt src={her.head} kind="head" w={40} h={40} fallback={<b>{name.slice(0, 1)}</b>} /> : <b>{name.slice(0, 1)}</b>}
              </span>
              <span className={styles.settleWho}>
                <span>{name}</span>
                <span className={styles.settleHp} aria-label={t('aria.hp', { hp: s.hp, max: view.maxHp })}>
                  <span className={styles.miniCells} aria-hidden="true">
                    {Array.from({ length: view.maxHp }, (_, i) => (
                      <i key={i} data-cell={i < s.hp ? 'on' : i < s.hp + s.lost ? 'lost' : 'off'} />
                    ))}
                  </span>
                  <span>
                    {s.hp}/{view.maxHp}
                  </span>
                  {s.lost > 0 && <span className={styles.loss}>{t('settle.hp', { n: s.lost })}</span>}
                </span>
              </span>
              <span className={styles.settleHand} aria-label={t(s.who === 'user' ? 'aria.handUser' : 'aria.handCharacter')}>
                {s.cards.map((c, i) => (
                  <span key={i}>
                    <TableCard card={c} faces={faces} />
                  </span>
                ))}
              </span>
              {s.gold != null && (
                <span className={styles.settleGold}>
                  <Coin />
                  {s.goldDelta > 0 ? t('settle.gold', { n: s.goldDelta }) : s.goldDelta}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {shopNext && <p className={styles.toShop}>{t('settle.toShop')}</p>}
    </section>
  );
}
