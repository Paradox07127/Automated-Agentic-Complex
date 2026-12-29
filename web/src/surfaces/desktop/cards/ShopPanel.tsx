// The shop between rounds, laid out as the game's. A good is picked first and bought with the key; its lock keeps it through a
// refresh.
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { ShopAction, WireEvent, WireShop, WireSlot, Who } from './api';
import type { Tab } from './InfoPanel';
import type { SideView, TableView } from './model';
import type { Seat } from './Settle';
import { Avatar } from './Avatar';
import { CardChange, ValueTip } from './ShopFx';
import { Carrots, Coin, entryOf, GameKey, isExtra, ItemIcon } from './art';
import { hud } from './gameUi';
import panel from './panel.module.css';
import styles from './ShopPanel.module.css';

interface ShopPanelProps {
  shop: WireShop;
  events: readonly WireEvent[];
  round: number;
  maxHp: number;
  sides: NonNullable<TableView['sides']>;
  faces: CardFaces | null;
  seats: Record<Who, Seat>;
  /** The step whose request is out. */
  busy: string | null;
  onShop: (body: ShopAction, key: string) => void;
  onLeave: () => void;
  onHelp: () => void;
  onInfo: (who: Who, tab?: Tab) => void;
  /** Under a dialog: no focus and no clicks. */
  inert: boolean;
}

interface SlotView {
  index: number;
  slot: WireSlot;
  /** sold: bought this visit; poor: costs more gold than the user has; full: a relic with every slot taken. */
  state: 'open' | 'sold' | 'poor' | 'full';
  /** Percent off the full price; 0 without a discount. */
  off: number;
}

export function ShopPanel({ shop, events, round, maxHp, sides, faces, seats, busy, onShop, onLeave, onInfo, onHelp, inert }: ShopPanelProps) {
  const me = sides.user;
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const shelf = shop.slots.map((slot, index): SlotView => ({
    index, slot, state: slot.sold ? 'sold' : slot.full ? 'full' : slot.price > me.gold ? 'poor' : 'open', off: Math.round((1 - slot.price / slot.full_price) * 100),
  }));
  // A refresh puts another good, or the same one at another price, at an unlocked slot: the pick holds the good it was made on.
  const [picked, setPicked] = useState<{ index: number; id: string | null; price: number } | null>(null);
  const isPicked = (s: SlotView) => s.index === picked?.index && s.slot.id === picked.id && s.slot.price === picked.price;
  const pick = shelf.find(isPicked);
  const chosen = pick?.state === 'open' ? pick : null;
  // A poor or full good can be picked: the key says why it cannot be bought.
  const cannot = pick?.state === 'poor' ? t('shop.poor') : pick?.state === 'full' ? t('shop.full') : t('shop.pick');
  const takesSlot = chosen?.slot.kind === 'relic' && !isExtra(me.slotless_relics, chosen.slot.id);
  const regular = me.relics.filter((r) => !isExtra(me.slotless_relics, r));
  const waiting = busy != null;
  return (
    <div className={styles.shop} role="dialog" aria-label={t('shop.title')} data-region inert={inert || undefined}>
      <header className={styles.top}>
        <span className={styles.leave}>
          <GameKey label={t('key.leave')} busy={busy === 'leave'} off={waiting ? t('reason.busy') : null} onPress={onLeave}>
            <img src={hud('deco_mainhud_exit_icon')} alt="" draggable={false} />
          </GameKey>
        </span>
        <span className={styles.round}>{t('round', { round })}</span>
        <span className={styles.gold} aria-label={t('shop.goldHave', { n: me.gold })}>
          <Coin />
          <b aria-hidden="true">{me.gold}</b>
          <ValueTip value={me.gold} />
        </span>
        <button type="button" className={styles.help} aria-label={t('help.title')} title={t('help.title')} onClick={onHelp}>
          <img src={hud('btn_common_settlement_icon_new')} alt="" draggable={false} />
        </button>
      </header>

      <h2 className={styles.title}>
        <span>{t('shop.title')}</span>
        <small>{t('shop.sub')}</small>
      </h2>

      <div className={styles.actions}>
        <span className={styles.refresh}>
          <GameKey
            label={t('shop.refresh')}
            name={t('shop.refreshCost', { n: shop.refresh_cost })}
            busy={busy === 'refresh'}
            off={shop.refresh_cost > me.gold ? t('shop.poor') : waiting ? t('reason.busy') : null}
            onPress={() => {
              onShop({ action: 'refresh' }, 'refresh');
              if (!pick?.slot.locked) setPicked(null);
            }}
          >
            <span className={styles.refreshCost} aria-hidden="true">
              <Coin />
              <b>{shop.refresh_cost}</b>
            </span>
            <img src={hud('dwr_entrust_refreshicon')} alt="" draggable={false} />
          </GameKey>
        </span>
        <span className={`${styles.finish} ${panel.quit}`}>
          <GameKey label={t('shop.finish')} busy={busy === 'finish'} off={waiting ? t('reason.busy') : null} onPress={() => onShop({ action: 'finish' }, 'finish')}>
            <img src={hud('icon_shopmain_17')} alt="" draggable={false} />
            <img src={hud('icon_shopmain_18')} alt="" draggable={false} />
          </GameKey>
        </span>
      </div>

      <ul className={styles.players} aria-label={t('shop.players')}>
        {Object.values(sides).filter(s => s.hp > 0).map(s =>
          <Player key={s.who} who={s.who} side={s} seat={seats[s.who]} onInfo={onInfo} />)}
      </ul>

      <ol className={styles.shelf} aria-label={t('shop.shelf')}>
        {shelf.map((s) => (
          <Good
            key={`${s.index}-${s.slot.id}`}
            s={s}
            art={art}
            slotless={me.slotless_relics}
            picked={isPicked(s)}
            busy={waiting}
            onPick={() => setPicked(isPicked(s) ? null : { index: s.index, id: s.slot.id, price: s.slot.price })}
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
          <dd>{me.cap}<ValueTip value={me.cap} /></dd>
        </div>
        <div>
          <dt>
            <img src={hud('icon_change_extra_sum')} alt="" draggable={false} />
            {t('shop.extra')}
          </dt>
          <dd>{me.extra}<ValueTip value={me.extra} /></dd>
        </div>
      </dl>

      <footer className={styles.bottom}>
        <section className={styles.block} aria-label={t('aria.hp', { hp: me.hp, max: maxHp })}>
          <h3>{t('shop.hp')}</h3>
          <p className={styles.count}>
            <b>{me.hp}</b>/{maxHp}
            <ValueTip value={me.hp} />
          </p>
          <span className={styles.cells} aria-hidden="true">
            <Carrots max={maxHp} cell={(i) => (i < me.hp ? 'on' : 'off')} />
          </span>
        </section>
        <section className={styles.block} data-wide>
          <h3>
            {t('shop.relics')}
            {takesSlot && <img className={styles.arrow} src={hud('bg_shopmain_arrow_1')} alt="" draggable={false} />}
          </h3>
          <button type="button" aria-label={t('shop.relicBar', { n: me.relics_used, max: me.relic_slots })} onClick={() => onInfo('user')}>
            <span className={styles.count}>
              <b>{me.relics_used}</b>/{me.relic_slots}
            </span>
            <span className={styles.relics}>
              {Array.from({ length: me.relic_slots }, (_, i) => {
                const id = regular[i];
                const next = takesSlot && i === me.relics_used;
                return (
                  <i key={i} data-next={next || undefined} data-empty={!id || undefined}>
                    {id && <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />}
                  </i>
                );
              })}
              {me.relics
                .filter((r) => isExtra(me.slotless_relics, r))
                .map((id) => (
                  <i key={id} data-extra>
                    <ItemIcon entry={entryOf(art, 'relic', id)} kind="relic" />
                  </i>
                ))}
            </span>
          </button>
        </section>
        <section className={styles.block} data-deck>
          <h3>{t('shop.deck')}</h3>
          <button type="button" aria-label={t('shop.deckOpen', { n: me.deck.length })} onClick={() => onInfo('user', 'deck')}>
            <span className={styles.count}>
              <b>{me.deck.length}</b>
            </span>
            <span className={styles.deckBack} aria-hidden="true">
              <img src={hud('icon_shopmain_7')} alt="" draggable={false} />
            </span>
          </button>
        </section>
        <span className={styles.buy} data-ready={chosen != null || undefined}>
          <GameKey
            label={chosen ? t('shop.buy') : cannot}
            busy={busy === 'buy'}
            off={!chosen ? cannot : waiting ? t('reason.busy') : null}
            onPress={() => {
              onShop({ action: 'buy', slot: chosen!.index }, 'buy');
              setPicked(null);
            }}
          >
            <span className={styles.cart} aria-hidden="true">
              <img src={hud('icon_shopmain_8')} alt="" draggable={false} />
              {chosen && <img src={hud('icon_shopmain_8_1')} alt="" draggable={false} />}
            </span>
          </GameKey>
        </span>
      </footer>
      <CardChange events={events} faces={faces} />
    </div>
  );
}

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

/** One good on the shelf; an empty slot when the relic pool had nothing left for it. */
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
          {entry?.desc}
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
          {s.slot.locked ? t('shop.locked') : t('shop.lock')}
        </button>
      )}
      {s.off > 0 && s.state !== 'sold' && <span className={styles.off}>{t('shop.off', { n: s.off })}</span>}
    </li>
  );
}
