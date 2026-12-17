// A seat's details, opened from its name plate as the game's player panel is: HP, gold, points over the cap and extra points
// in the cyan block at the left; at the right the seat's relics (name and description, the ones that take no slot flagged),
// its hand and its deck by suit with the temporary cards counted. Both seats' are public, as in the game.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { SideView } from '../../../pages/play/model';
import { bySuit } from '../../../pages/play/shop';
import { Btn, CharacterArt } from '../../../ui';
import { Coin, entryOf, isExtra, ItemIcon, SuitPip, TableCard } from './art';
import styles from './Panels.module.css';

type Tab = 'relics' | 'hand' | 'deck';
const TABS: readonly Tab[] = ['relics', 'hand', 'deck'];

export function InfoPanel({ side, name, head, maxHp, faces, onClose }: {
  side: SideView; name: string; head?: string | undefined; maxHp: number; faces: CardFaces | null; onClose: () => void;
}) {
  const { t } = useTranslation('play');
  const [tab, setTab] = useState<Tab>('relics');
  const art = faces?.shop ?? null;
  const used = side.relics.filter((id) => !isExtra(art, id)).length;
  return (
    <div className={styles.infoScrim} data-region onClick={onClose}>
      <section className={styles.info} role="dialog" aria-modal="true" aria-label={t('info.title', { name })} onClick={(e) => e.stopPropagation()}>
        <aside className={styles.card}>
          <header>
            <span className={styles.settleHead}>
              {side.who === 'character' ? <CharacterArt src={head} kind="head" w={48} h={48} fallback={<b>{name.slice(0, 1)}</b>} /> : <b>{name.slice(0, 1)}</b>}
            </span>
            <b>{name}</b>
          </header>
          <dl>
            <div>
              <dt>{t('info.hp')}</dt>
              <dd>
                <b>{side.hp}</b>/{maxHp}
              </dd>
            </div>
            <div>
              <dt>{t('info.gold')}</dt>
              <dd>
                <b>{side.gold ?? 0}</b>
                <Coin />
              </dd>
            </div>
            <div>
              <dt>{t('info.points')}</dt>
              <dd>
                <b>{side.points}</b>
                <small>{t('info.cap', { n: side.cap })}</small>
              </dd>
            </div>
            <div>
              <dt>{t('info.extra')}</dt>
              <dd>
                <b>+{side.extra}</b>
              </dd>
            </div>
          </dl>
          <p>{t('info.rule')}</p>
        </aside>
        <div className={styles.tabsBody}>
          <div className={styles.tabs} role="tablist">
            {TABS.map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
                {t(`info.${k}`)}
              </button>
            ))}
            <span className={styles.close}>
              <Btn variant="ghost" size="sm" onClick={onClose}>
                {t('info.close')}
              </Btn>
            </span>
          </div>
          <div className={styles.tabPage} role="tabpanel">
            {tab === 'relics' && (
              <>
                <p className={styles.tally}>{t('info.slots', { n: used, max: side.relicSlots })}</p>
                {side.relics.length === 0 ? (
                  <p className={styles.none}>{t('info.noRelics')}</p>
                ) : (
                  <ul className={styles.relicRows}>
                    {side.relics.map((id) => {
                      const e = entryOf(art, 'relic', id);
                      return (
                        <li key={id}>
                          <span className={styles.rowIcon}>
                            <ItemIcon entry={e} kind="relic" />
                          </span>
                          <span>
                            <b>{e?.name ?? t('shop.kind.relic')}</b>
                            {isExtra(art, id) && <small className={styles.extraFlag}>{t('shop.extraRelic')}</small>}
                            {e?.desc && <span>{e.desc}</span>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
            {tab === 'hand' &&
              (side.cards.length === 0 ? (
                <p className={styles.none}>{t('info.noHand')}</p>
              ) : (
                <div className={styles.cardRow}>
                  {side.cards.map((c, i) => (
                    <span key={i}>
                      <TableCard card={c} faces={faces} />
                    </span>
                  ))}
                </div>
              ))}
            {tab === 'deck' && (
              <>
                <p className={styles.tally}>{t('info.deckCount', { n: side.deckCount })}</p>
                <ul className={styles.suitRows}>
                  {bySuit(side.deck).map((row) => (
                    <li key={row.suit}>
                      <span className={styles.suitHead}>
                        <SuitPip suit={row.suit} />
                        <b>{row.cards.length}</b>
                      </span>
                      <span className={styles.cardRow} data-small>
                        {row.cards.map((c, i) => (
                          <span key={i} data-temp={c.temp || undefined}>
                            <TableCard card={c} faces={faces} />
                          </span>
                        ))}
                      </span>
                      {row.temp > 0 && <small>{t('info.temp', { n: row.temp })}</small>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
