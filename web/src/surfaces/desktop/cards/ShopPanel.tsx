// The shop between rounds, laid out as the game's: leave, the round, the seconds left, gold, refresh and finish along the top;
// the two players and whether each is done on the left; the shelf of 3 to 5 goods in the middle; the user's cap, extra points,
// HP, relic bar and deck along the bottom with the buy key. A good is picked first and bought with the key; its lock keeps it
// through a refresh.
import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { ShopAction, WireGame, Who } from '../../../pages/play/api';
import type { SideView, TableView } from '../../../pages/play/model';
import { shelfView, type SlotView } from '../../../pages/play/shop';
import { Btn, CharacterArt } from '../../../ui';
import { Coin, entryOf, isExtra, ItemIcon } from './art';
import styles from './ShopPanel.module.css';

export interface ShopPanelProps {
  game: WireGame;
  view: TableView;
  faces: CardFaces | null;
  her: { name: string; head?: string | undefined };
  /** Seconds left of the shop. */
  left: number | null;
  /** The step whose request is out. */
  busy: string | null;
  onShop: (body: ShopAction, key: string) => void;
  onLeave: () => void;
  onInfo: (who: Who) => void;
}

export function ShopPanel({ game, view, faces, her, left, busy, onShop, onLeave, onInfo }: ShopPanelProps) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const shelf = shelfView(game, (id) => isExtra(art, id));
  const [picked, setPicked] = useState<number | null>(null);
  const me = view.sides!.user;
  const she = view.sides!.character;
  if (!shelf) return null;
  const chosen = shelf.slots.find((s) => s.index === picked && s.state === 'open') ?? null;
  const takesSlot = chosen?.slot.kind === 'relic' && !isExtra(art, chosen.slot.id);
  const waiting = busy != null;
  const refreshPoor = shelf.refreshCost > shelf.gold;
  return (
    <div className={styles.shop} role="dialog" aria-label={t('shop.title')} data-region>
      <header className={styles.top}>
        <span className={styles.leave}>
          <Btn variant="ghost" size="sm" disabled={waiting} disabledReason={t('reason.busy')} loading={busy === 'leave'} onClick={onLeave}>
            {t('key.leave')}
          </Btn>
        </span>
        <span className={styles.round}>{t('round', { round: view.round })}</span>
        <span className={styles.clock} role="timer" data-warn={(left != null && left < 10) || undefined}>
          <span className={styles.hourglass} aria-hidden="true" />
          <b>{left ?? '—'}</b>
          <span>{t('shop.closes')}</span>
        </span>
        <span className={styles.wallet}>
          <span className={styles.gold} aria-label={t('shop.goldHave', { n: shelf.gold })}>
            <Coin />
            <b>{shelf.gold}</b>
          </span>
          <Btn
            variant="ghost"
            size="sm"
            disabled={waiting || refreshPoor}
            disabledReason={refreshPoor ? t('shop.poor') : t('reason.busy')}
            loading={busy === 'refresh'}
            onClick={() => onShop({ action: 'refresh' }, 'refresh')}
          >
            {t('shop.refresh', { n: shelf.refreshCost })}
          </Btn>
        </span>
        <span className={styles.finish}>
          <Btn variant="danger" size="sm" disabled={waiting} disabledReason={t('reason.busy')} loading={busy === 'finish'} onClick={() => onShop({ action: 'finish' }, 'finish')}>
            {t('shop.finish')}
          </Btn>
        </span>
      </header>

      <h2 className={styles.title}>
        <span>{t('shop.title')}</span>
        <small>{t('shop.sub')}</small>
      </h2>

      <ul className={styles.players} aria-label={t('shop.players')}>
        <Player who="user" side={me} name={t('side.user')} onInfo={onInfo} />
        <Player who="character" side={she} name={her.name} head={her.head} onInfo={onInfo} />
      </ul>

      <ol className={styles.shelf} aria-label={t('shop.shelf')} style={{ '--slots': shelf.slots.length } as CSSProperties}>
        {shelf.slots.map((s) => (
          <Good
            key={`${s.index}-${s.slot.id}`}
            s={s}
            art={art}
            picked={picked === s.index}
            busy={waiting}
            onPick={() => setPicked(picked === s.index ? null : s.index)}
            onLock={() => onShop({ action: 'lock', slot: s.index }, `lock-${s.index}`)}
          />
        ))}
      </ol>

      <dl className={styles.caps}>
        <div>
          <dt>{t('shop.cap')}</dt>
          <dd>{me.cap}</dd>
        </div>
        <div>
          <dt>{t('shop.extra')}</dt>
          <dd>{me.extra}</dd>
        </div>
      </dl>

      <footer className={styles.bottom}>
        <section className={styles.block} aria-label={t('aria.hp', { hp: me.hp, max: view.maxHp })}>
          <h3>{t('shop.hp')}</h3>
          <p className={styles.count}>
            <b>{me.hp}</b>/{view.maxHp}
          </p>
          <span className={styles.cells} aria-hidden="true">
            {Array.from({ length: view.maxHp }, (_, i) => (
              <i key={i} data-on={i < me.hp || undefined} />
            ))}
          </span>
        </section>
        <section className={styles.block} data-wide>
          <h3>{t('shop.relics')}</h3>
          <button type="button" aria-label={t('shop.relicBar', { n: shelf.used, max: shelf.relicSlots })} onClick={() => onInfo('user')}>
            <span className={styles.count}>
              <b>{shelf.used}</b>/{shelf.relicSlots}
            </span>
            <span className={styles.relics}>
              {Array.from({ length: shelf.relicSlots }, (_, i) => {
                const id = me.relics.filter((r) => !isExtra(art, r))[i];
                const next = takesSlot && i === shelf.used;
                return (
                  <i key={i} data-next={next || undefined} data-empty={!id || undefined}>
                    {id && <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />}
                  </i>
                );
              })}
              {me.relics
                .filter((r) => isExtra(art, r))
                .map((id) => (
                  <i key={id} data-extra>
                    <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />
                  </i>
                ))}
            </span>
          </button>
        </section>
        <section className={styles.block}>
          <h3>{t('shop.deck')}</h3>
          <button type="button" aria-label={t('shop.deckOpen', { n: me.deckCount })} onClick={() => onInfo('user')}>
            <span className={styles.count}>
              <b>{me.deckCount}</b>
            </span>
            <span className={styles.deckBack} aria-hidden="true">
              {faces ? <img src={faces.back} alt="" draggable={false} /> : <i />}
            </span>
          </button>
        </section>
        <span className={styles.buy} data-ready={chosen != null || undefined}>
          <Btn
            variant={chosen ? 'primary' : 'ghost'}
            size="lg"
            disabled={!chosen || waiting}
            disabledReason={waiting ? t('reason.busy') : t('shop.pick')}
            loading={busy === 'buy'}
            onClick={() => {
              if (!chosen) return;
              onShop({ action: 'buy', slot: chosen.index }, 'buy');
              setPicked(null);
            }}
          >
            {chosen ? t('shop.buy') : t('shop.pick')}
          </Btn>
        </span>
      </footer>
    </div>
  );
}

/** A player in the left column: their head, and whether they are still choosing or done. */
function Player({ who, side, name, head, onInfo }: { who: Who; side: SideView; name: string; head?: string | undefined; onInfo: (who: Who) => void }) {
  const { t } = useTranslation('play');
  const state = side.ready ? 'ready' : 'wait';
  return (
    <li data-who={who} data-state={state}>
      <button type="button" aria-label={t('aria.plate', { name })} onClick={() => onInfo(who)}>
        <span className={styles.head}>
          {who === 'character' ? <CharacterArt src={head} kind="head" w={40} h={40} fallback={<b>{name.slice(0, 1)}</b>} /> : <b>{name.slice(0, 1)}</b>}
        </span>
        <span className={styles.who}>{name}</span>
        <span className={styles.state} data-state={state}>
          <i aria-hidden="true" />
          {t(`shop.${state}`)}
        </span>
      </button>
    </li>
  );
}

/** One good on the shelf: its lock, discount, icon, name, description and price, greyed once sold. */
function Good({ s, art, picked, busy, onPick, onLock }: {
  s: SlotView; art: CardFaces['shop'] | null; picked: boolean; busy: boolean; onPick: () => void; onLock: () => void;
}) {
  const { t } = useTranslation('play');
  const entry = entryOf(art, s.slot.kind, s.slot.id);
  const name = entry?.name ?? t(`shop.kind.${s.slot.kind}`);
  const extra = s.slot.kind === 'relic' && isExtra(art, s.slot.id);
  return (
    <li className={styles.good} data-state={s.state} data-picked={picked || undefined} data-kind={s.slot.kind}>
      <button type="button" aria-pressed={picked} disabled={s.state === 'sold'} aria-label={t('shop.goodLabel', { name, n: s.slot.price })} onClick={onPick}>
        <span className={styles.art}>
          <ItemIcon entry={entry} kind={s.slot.kind} />
        </span>
        <span className={styles.rule} aria-hidden="true" />
        <span className={styles.name}>{name}</span>
        {extra && <span className={styles.flag}>{t('shop.extraRelic')}</span>}
        <span className={styles.desc}>{entry?.desc ?? ''}</span>
        <span className={styles.price}>
          {s.state === 'full' ? (
            <span className={styles.why}>{t('shop.full')}</span>
          ) : (
            s.state === 'poor' && <span className={styles.why}>{t('shop.poor')}</span>
          )}
          <Coin />
          <b>{s.slot.price}</b>
          {s.off > 0 && <s>{s.slot.full_price}</s>}
        </span>
        {s.state === 'sold' && <span className={styles.sold}>{t('shop.sold')}</span>}
      </button>
      {s.state !== 'sold' && (
        <button type="button" data-lock aria-pressed={s.slot.locked} disabled={busy} onClick={onLock}>
          {s.slot.locked ? t('shop.unlock') : t('shop.lock')}
        </button>
      )}
      {s.off > 0 && s.state !== 'sold' && <span className={styles.off}>{t('shop.off', { n: s.off })}</span>}
    </li>
  );
}
