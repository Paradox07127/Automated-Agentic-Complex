// The shop between rounds, laid out as the game's: leave and the round at the top left, the shop's clock in the middle, gold
// with refresh and the red 结束购买 at the right; the two players' heads and whether each is ready on the left; the shelf of 3
// to 5 goods in the middle; the user's cap and extra points, carrots, blessing bar and deck along the bottom with the buy key.
// A good is picked first and bought with the key; its lock keeps it through a refresh.
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { ShopAction, WireGame, Who } from './api';
import type { Tab } from './InfoPanel';
import type { SideView, TableView } from './model';
import type { Seat } from './Settle';
import { shelfView, type SlotView } from './shop';
import { Avatar } from './Avatar';
import { Coin, entryOf, isExtra, ItemIcon } from './art';
import { hud } from './gameUi';
import styles from './ShopPanel.module.css';

interface ShopPanelProps {
  game: WireGame;
  view: TableView;
  faces: CardFaces | null;
  seats: Record<Who, Seat>;
  /** Seconds left of the shop. */
  left: number | null;
  /** The step whose request is out. */
  busy: string | null;
  onShop: (body: ShopAction, key: string) => void;
  onLeave: () => void;
  onInfo: (who: Who, tab?: Tab) => void;
  /** Under a dialog: no focus and no clicks. */
  inert: boolean;
}

export function ShopPanel({ game, view, faces, seats, left, busy, onShop, onLeave, onInfo, inert }: ShopPanelProps) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const shelf = shelfView(game);
  // A refresh puts another good at an unlocked slot: the pick holds the good it was made on.
  const [picked, setPicked] = useState<{ index: number; id: string | null } | null>(null);
  const me = view.sides!.user;
  const she = view.sides!.character;
  if (!shelf) return null;
  const isPicked = (s: SlotView) => s.index === picked?.index && s.slot.id === picked.id;
  const pick = shelf.slots.find(isPicked) ?? null;
  const chosen = pick?.state === 'open' ? pick : null;
  // A poor or full good can be picked: the key says why it cannot be bought.
  const cannot = pick?.state === 'poor' ? t('shop.poor') : pick?.state === 'full' ? t('shop.full') : null;
  const takesSlot = chosen?.slot.kind === 'relic' && !isExtra(me.slotless, chosen.slot.id);
  const regular = me.relics.filter((r) => !isExtra(me.slotless, r));
  const waiting = busy != null;
  const refreshPoor = shelf.refreshCost > shelf.gold;
  return (
    <div className={styles.shop} role="dialog" aria-label={t('shop.title')} data-region inert={inert || undefined}>
      <header className={styles.top}>
        <span className={styles.leave}>
          <GameKey label={t('key.leave')} busy={busy === 'leave'} off={waiting ? t('reason.busy') : null} onPress={onLeave}>
            <img src={hud('deco_mainhud_exit_icon')} alt="" draggable={false} />
          </GameKey>
        </span>
        <span className={styles.round}>{t('round', { round: view.round })}</span>
        <span className={styles.clock} role="timer" data-warn={(left != null && left < 10) || undefined}>
          <img src={hud('deco_card_game_hud_33_1')} alt="" draggable={false} />
          <b>{left ?? '—'}</b>
          <span>{t('shop.closes')}</span>
          <img className={styles.bunny} src={hud('icon_shopmain_2')} alt="" draggable={false} />
        </span>
        <span className={styles.gold} aria-label={t('shop.goldHave', { n: shelf.gold })}>
          <Coin />
          <b aria-hidden="true">{shelf.gold}</b>
        </span>
      </header>

      <h2 className={styles.title}>
        <span>{t('shop.title')}</span>
        <small>{t('shop.sub')}</small>
      </h2>

      <div className={styles.actions}>
        <span className={styles.refresh}>
          <GameKey
            label={t('shop.refresh')}
            name={t('shop.refreshCost', { n: shelf.refreshCost })}
            busy={busy === 'refresh'}
            off={refreshPoor ? t('shop.poor') : waiting ? t('reason.busy') : null}
            onPress={() => onShop({ action: 'refresh' }, 'refresh')}
          >
            <span className={styles.refreshCost} aria-hidden="true">
              <Coin />
              <b>{shelf.refreshCost}</b>
            </span>
          </GameKey>
        </span>
        <span className={styles.finish}>
          <GameKey label={t('shop.finish')} busy={busy === 'finish'} off={waiting ? t('reason.busy') : null} onPress={() => onShop({ action: 'finish' }, 'finish')}>
            <img src={hud('deco_card_game_hud_02_1')} alt="" draggable={false} />
          </GameKey>
        </span>
      </div>

      <ul className={styles.players} aria-label={t('shop.players')}>
        <Player who="user" side={me} seat={seats.user} onInfo={onInfo} />
        <Player who="character" side={she} seat={seats.character} onInfo={onInfo} />
      </ul>

      <ol className={styles.shelf} aria-label={t('shop.shelf')}>
        {shelf.slots.map((s) => (
          <Good
            key={`${s.index}-${s.slot.id}`}
            s={s}
            art={art}
            slotless={me.slotless}
            picked={isPicked(s)}
            busy={waiting}
            onPick={() => setPicked(isPicked(s) ? null : { index: s.index, id: s.slot.id })}
            onLock={() => onShop({ action: 'lock', slot: s.index }, `lock-${s.index}`)}
          />
        ))}
      </ol>

      <dl className={styles.caps}>
        <div>
          <dt>
            <img src={hud('icon_change_maxlimit_points')} alt="" draggable={false} />
            {t('shop.cap')}
          </dt>
          <dd>{me.cap}</dd>
        </div>
        <div>
          <dt>
            <img src={hud('icon_change_extra_sum')} alt="" draggable={false} />
            {t('shop.extra')}
          </dt>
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
          <h3>
            {t('shop.relics')}
            {takesSlot && <img className={styles.arrow} src={hud('bg_shopmain_arrow_1')} alt="" draggable={false} />}
          </h3>
          <button type="button" aria-label={t('shop.relicBar', { n: shelf.used, max: shelf.relicSlots })} onClick={() => onInfo('user')}>
            <span className={styles.count}>
              <b>{shelf.used}</b>/{shelf.relicSlots}
            </span>
            <span className={styles.relics}>
              {Array.from({ length: shelf.relicSlots }, (_, i) => {
                const id = regular[i];
                const next = takesSlot && i === shelf.used;
                return (
                  <i key={i} data-next={next || undefined} data-empty={!id || undefined}>
                    {id && <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />}
                  </i>
                );
              })}
              {me.relics
                .filter((r) => isExtra(me.slotless, r))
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
          <button type="button" aria-label={t('shop.deckOpen', { n: me.deckCount })} onClick={() => onInfo('user', 'deck')}>
            <span className={styles.count}>
              <b>{me.deckCount}</b>
            </span>
            <span className={styles.deckBack} aria-hidden="true">
              {faces ? <img src={faces.back} alt="" draggable={false} /> : <i />}
            </span>
          </button>
        </section>
        <span className={styles.buy} data-ready={chosen != null || undefined}>
          <GameKey
            label={chosen ? t('shop.buy') : (cannot ?? t('shop.pick'))}
            busy={busy === 'buy'}
            off={!chosen ? (cannot ?? t('shop.pick')) : waiting ? t('reason.busy') : null}
            onPress={() => {
              if (!chosen) return;
              onShop({ action: 'buy', slot: chosen.index }, 'buy');
              setPicked(null);
            }}
          >
            <span className={styles.cart} aria-hidden="true">
              {chosen && <img src={hud('icon_shopmain_8_1')} alt="" draggable={false} />}
            </span>
          </GameKey>
        </span>
      </footer>
    </div>
  );
}

/** One of the shop's game keys: its icon and label; `name` its name for a reader when the label is not all of it; `off` says
 *  why it cannot be pressed now. */
function GameKey({ label, name, busy, off, onPress, children }: {
  label: string; name?: string; busy: boolean; off: string | null; onPress: () => void; children?: ReactNode;
}) {
  return (
    <button type="button" aria-label={name} aria-disabled={off != null || undefined} aria-busy={busy || undefined} title={off ?? undefined} onClick={() => off == null && onPress()}>
      {children}
      <span>{label}</span>
    </button>
  );
}

/** A player in the left column: their head, and the game's hourglass while they choose or its tick once they are ready. */
function Player({ who, side, seat, onInfo }: { who: Who; side: SideView; seat: Seat; onInfo: (who: Who) => void }) {
  const { t } = useTranslation('play');
  const state = side.ready ? 'ready' : 'wait';
  return (
    <li data-who={who} data-state={state}>
      <button type="button" aria-label={t('aria.plate', { name: seat.name })} onClick={() => onInfo(who)}>
        {who === 'user' && <img className={styles.self} src={hud('icon_info_02')} alt="" draggable={false} />}
        <Avatar src={seat.head} className={styles.head} />
        <span className={styles.who} title={seat.name}>
          {seat.name}
        </span>
        <span className={styles.state} data-state={state}>
          <img src={hud(state === 'ready' ? 'deco_card_game_hud_251' : 'deco_card_game_hud_252')} alt="" draggable={false} />
          <span>{t(`shop.${state}`)}</span>
        </span>
      </button>
    </li>
  );
}

/** One good on the shelf: its lock, discount, icon, name, description and price, greyed once sold; an empty slot when the
 *  relic pool had nothing left for it. */
function Good({ s, art, slotless, picked, busy, onPick, onLock }: {
  s: SlotView; art: CardFaces['shop'] | null; slotless: readonly string[]; picked: boolean; busy: boolean; onPick: () => void; onLock: () => void;
}) {
  const { t } = useTranslation('play');
  const id = useId();
  if (s.slot.id === null) return <li className={styles.good} data-state="sold" data-kind={s.slot.kind} />;
  const entry = entryOf(art, s.slot.kind, s.slot.id);
  const name = entry?.name ?? t(`shop.kind.${s.slot.kind}`);
  const extra = s.slot.kind === 'relic' && isExtra(slotless, s.slot.id);
  const why = s.state === 'full' || s.state === 'poor';
  return (
    <li className={styles.good} data-state={s.state} data-picked={picked || undefined} data-kind={s.slot.kind}>
      <button
        type="button"
        aria-pressed={picked}
        disabled={s.state === 'sold'}
        aria-label={t('shop.goodLabel', { name, n: s.slot.price })}
        aria-describedby={why ? `${id}-desc ${id}-why` : `${id}-desc`}
        onClick={onPick}
      >
        <span className={styles.art}>
          <ItemIcon entry={entry} kind={s.slot.kind} />
        </span>
        <span className={styles.rule} aria-hidden="true" />
        <span className={styles.name}>{name}</span>
        {extra && <span className={styles.flag}>{t('shop.extraRelic')}</span>}
        <span className={styles.desc} id={`${id}-desc`}>
          {entry?.desc ?? ''}
        </span>
        <span className={styles.price}>
          {why && (
            <span className={styles.why} id={`${id}-why`}>
              {t(s.state === 'full' ? 'shop.full' : 'shop.poor')}
            </span>
          )}
          <Coin />
          <b>{s.slot.price}</b>
          {s.off > 0 && <s>{s.slot.full_price}</s>}
        </span>
        {picked && <img className={styles.tick} src={hud('icon_shopmain_8_1')} alt="" draggable={false} />}
        {s.state === 'sold' && <span className={styles.sold}>{t('shop.sold')}</span>}
      </button>
      {s.state !== 'sold' && (
        <button type="button" data-lock aria-label={t('shop.lockLabel', { name })} aria-pressed={s.slot.locked} aria-busy={busy || undefined} disabled={busy} title={busy ? t('reason.busy') : undefined} onClick={onLock}>
          <img src={hud('icon_shopmain_lock_2')} alt="" draggable={false} />
          {s.slot.locked ? t('shop.unlock') : t('shop.lock')}
        </button>
      )}
      {s.off > 0 && s.state !== 'sold' && <span className={styles.off}>{t('shop.off', { n: s.off })}</span>}
    </li>
  );
}
