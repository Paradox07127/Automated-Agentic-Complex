import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardFaces, type CardsSeat } from '../../bridge';
import { AgentdCallError } from '../../bridge/agentd';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { Btn } from '../../ui/Btn';
import { Dialog } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { useCountdown } from '../../ui/useCountdown';
import { actOn, leaveGame, readTable, shopOn, startGame, type ShopAction, type WireGame, type WireTable, type Who } from './cards/api';
import { hud, useCardArt } from './cards/gameUi';
import { useTableChanges } from './cards/live';
import { ACTION_OF, tableView, type Key, type KeyView, type Mark, type SideView, type TableView } from './cards/model';
import { tableOf } from './cards/table';
import { stepFailure } from './cards/usePlayTable';
import { EffectReport } from './cards/EffectReport';
import { InfoPanel, type Tab } from './cards/InfoPanel';
import { Pending } from './cards/Pending';
import { Settle, type Seat } from './cards/Settle';
import { Avatar } from './cards/Avatar';
import { FinalSettle } from './cards/FinalSettle';
import { ShopPanel } from './cards/ShopPanel';
import { cardLabel } from './cards/art';
import { GameCardBack, GameCardFace } from './GameCard';
import { useOut } from './hooks/useOut';
import { useRegions } from './hooks/useRegions';
import styles from './CardsRoot.module.css';

/** A key of the table, leave, or a shop step (`buy`, `refresh`, `finish`, `lock-<slot>`, `pick`). */
type Busy = Key | 'leave' | string | null;

/** The table read on open and again at each step agentd announces on /feed (its own as well); each step's reply replaces
 *  it, a failed step says why and reads it again. An answer to a request older than the latest one is dropped. */
function useTable() {
  const { t } = useTranslation('play');
  const [game, setGame] = useState<WireGame | null>(null);
  const [read, setRead] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const running = useRef(false);
  const asked = useRef(0);
  // The failure on screen is a read's, which the next read that succeeds clears; a step's stays.
  const readFailed = useRef(false);

  const reread = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const table = await readTable();
      if (mine !== asked.current) return;
      setGame(table.game);
      setRead(true);
      if (readFailed.current) {
        readFailed.current = false;
        setFailure(null);
      }
    } catch (e) {
      if (mine !== asked.current) return;
      const reason = failureText(e instanceof AgentdCallError ? e : { status: 0, ...bridgeFailure(e) }).text;
      readFailed.current = true;
      setFailure(t('error.read', { reason }));
    }
  }, [t]);
  useEffect(() => void reread(), [reread]);
  useTableChanges(() => void reread());

  const run = async (key: Busy, call: () => Promise<WireTable>) => {
    if (running.current) return;
    running.current = true;
    setBusy(key);
    setFailure(null);
    const mine = ++asked.current;
    try {
      const table = await call();
      if (mine === asked.current) setGame(table.game);
      setRead(true);
    } catch (e) {
      readFailed.current = false;
      setFailure(stepFailure(e));
      void reread();
    } finally {
      running.current = false;
      setBusy(null);
    }
  };
  const press = (key: Key) => {
    const action = ACTION_OF[key];
    void run(key, action ? () => actOn(action) : startGame);
  };
  const shop = (body: ShopAction, key: string) => void run(key, () => shopOn(body));
  const retry = () => {
    if (running.current) return;
    setFailure(null);
    setBusy('retry');
    void reread().finally(() => setBusy((b) => (b === 'retry' ? null : b)));
  };
  // A failed read leaves the table on screen out of date: its keys wait for one that succeeds.
  const stale = !read || (failure != null && readFailed.current);
  return { game, read, failure, stale, busy, press, shop, retry, leave: () => void run('leave', leaveGame) };
}

/** Her name, head and portrait from the character list, read again when the current character changes; this overlay gets no
 *  desktop state. */
function useHer(): { name: string; head?: string | undefined; portrait?: string | undefined } | null {
  const [runtime] = useRuntimeSnapshot();
  const current = runtime?.character.current;
  const [her, setHer] = useState<{ name: string; head?: string | undefined; portrait?: string | undefined } | null>(null);
  useEffect(() => {
    let alive = true;
    getBridge()
      .character.list()
      .then(
        (list) => {
          const c = list.find((e) => e.active);
          if (alive) setHer(c ? { name: c.name, head: c.head, portrait: c.portrait } : null);
        },
        (e: unknown) => console.error('cards: character list failed', e),
      );
    return () => {
      alive = false;
    };
  }, [current]);
  return her;
}

/** The HUD pieces the stylesheet lays as backgrounds, masks and frames, each as `--<game name>`. */
const BACKDROPS = [
  'deco_card_game_hud_232', 'deco_card_game_hud_229', 'deco_card_game_hud_230', 'deco_card_game_hud_235', 'deco_card_game_hud_234',
  'deco_card_game_hud_39', 'deco_card_game_hud_03', 'deco_card_game_hud_04', 'deco_card_game_hud_237', 'deco_card_game_hud_259',
  'deco_card_game_hud_248', 'deco_card_game_hud_249', 'deco_card_game_hud_250', 'icon_info_04', 'icon_info_04_1', 'icon_info_04_2',
  'common_head_shadow_bg', 'deco_card_game_hud_171', 'bg_shop_discount_tag', 'bg_shopmain_deco_9',
];
const BACKDROP_STYLE = Object.fromEntries(BACKDROPS.map((n) => [`--${n}`, `url("${hud(n)}")`])) as CSSProperties;

/** agentd's seconds left, which may be fractional, as the whole seconds a countdown shows. */
const wholeSeconds = (s: number | null | undefined) => (s == null ? null : Math.ceil(s));

/** How long a piece that goes stays for its out animation: --ef-dur-g-panel-out. */
const OUT_MS = 167;

/** The page's size, again on each resize. */
function usePage() {
  const read = () => ({ width: window.innerWidth, height: window.innerHeight });
  const [page, setPage] = useState(read);
  useEffect(() => {
    const resized = () => setPage(read());
    window.addEventListener('resize', resized);
    return () => window.removeEventListener('resize', resized);
  }, []);
  return page;
}

/** The HUD laid over her table (`tableOf`); over the bottom of the screen until native says where she sits. */
function tableStyle(seat: CardsSeat | null, page: { width: number; height: number }): CSSProperties {
  if (!seat) return {};
  const b = tableOf(seat, page);
  return {
    '--t': `${b.unit}px`, '--tl': `${b.left}px`, '--tt': `${b.top}px`, '--tw': `${b.width}px`, '--mid': `${b.mid}px`, '--fan': `${b.fan}px`,
    '--hand': `${b.hand}px`, '--her-x': `${b.herX}px`, '--her-y': `${b.herY}px`,
  } as CSSProperties;
}

/** `stack.html#/cards`: 和角色打牌 over her table, which the renderer draws under her in the lower middle of the screen with
 *  the desktop on both sides, laid out as the game's table HUD sized to the table. Over the table's top left the leave key,
 *  the round and what it costs to lose it, with what happened under them; the user's gold over its top right. The user's
 *  hand is held as a fan at the bottom middle with their points left of it and their seconds left and HP right of it; her
 *  name, points and HP hang right of her head (`cards.onSeat`), and each side's bust, 21 or stand shows as a bubble over its
 *  cards. 停牌 is the blue key at the table's lower left, the other key the yellow one at its lower right. A settled round
 *  shows its summary until agentd moves on; between rounds the shop covers the table until the user is done, and a choice agentd waits for opens
 *  over everything. The user's relics report at the top left as they fire. A seat's plate opens its details. Only the keys
 *  and plates take the pointer. */
export function CardsRoot() {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const { game, read, failure, stale, busy, press, shop, retry, leave } = useTable();
  const [seat, setSeat] = useState<CardsSeat | null>(null);
  useEffect(() => getBridge().cards.onSeat(setSeat), []);
  const page = usePage();
  const { faces, missing } = useCardArt();
  const found = useHer();
  const her = { name: found?.name ?? t('side.character'), head: found?.head };
  const name = her.name;
  const seats: Record<Who, Seat> = { user: { name: t('side.user') }, character: { name, head: found?.head, theme: found?.portrait } };
  // agentd gives the user the whole choice time again at each step, often the same seconds as the table before.
  const left = useCountdown(wholeSeconds(game?.choice_left_s), true, game);
  const shopLeft = useCountdown(wholeSeconds(game?.shop_left_s));
  const settleLeft = useCountdown(wholeSeconds(game?.settle_left_s));
  const [info, setInfo] = useState<{ who: Who; tab?: Tab | undefined } | null>(null);
  const [asking, setAsking] = useState(false);
  const v = tableView(game);
  // A game still being played is lost by leaving, so 离场 asks first.
  const leaving = asking && v.leave;
  useEffect(() => {
    if (!v.leave) setAsking(false);
  }, [v.leave]);
  // A new phase or choice runs its own countdown: the details must not cover it.
  useEffect(() => setInfo(null), [v.phase, v.pending != null]);
  useRegions(ref);
  const user = v.sides?.user;
  const herSide = v.sides?.character;
  const shopping = game != null && v.phase === 'shop' && user != null && !user.ready && game.shop != null;
  // agentd ends the last round's summary; then the game's result shows.
  const final = v.phase === 'over' && game?.settle_left_s == null;
  const count = game?.settle_count_s ?? null;
  const infoSide = info && v.sides?.[info.who];
  // Under an open dialog the table and the shop take no focus and no clicks.
  const covered = (v.pending != null && user != null) || infoSide != null || leaving;
  const clock = v.phase === 'turn' || v.phase === 'shop' ? (v.phase === 'shop' ? shopLeft : left) : null;
  const main = v.keys.find((k) => k.key !== 'stand');
  const stand = useOut(v.keys.find((k) => k.key === 'stand'), OUT_MS);
  const keyOf = (k: KeyView, out = false) => (
    <TableKey
      key={k.key}
      tone={k.key === 'stand' ? 'stand' : 'go'}
      name={k.key}
      state={out ? 'out' : busy === k.key ? 'choice' : busy != null ? 'notSelect' : !read || !k.enabled ? 'empty' : 'normal'}
      reason={busy != null || !read ? t('reason.busy') : t('reason.notNow')}
      onPress={() => press(k.key)}
      tip={k.key === 'hit' && user ? <PickTip tip={user.tip} /> : null}
    >
      {t(`key.${k.key}`)}
    </TableKey>
  );
  return (
    <div ref={ref} className={styles.root} style={BACKDROP_STYLE} data-surface-root="cards" data-theme="dark" data-phase={v.phase} data-status={v.status} data-art={missing ? 'missing' : undefined}>
      {!shopping && !final && (
        <section className={styles.hud} aria-label={t('aria.table')} style={tableStyle(seat, page)} inert={covered || undefined}>
          {!failure || !stale ? (
            // The main key first: it leads the tab order, as it did beside 停牌.
            <>
              {main && keyOf(main)}
              {stand.shown && keyOf(stand.shown, stand.out)}
            </>
          ) : (
            <TableKey tone="go" name="retry" state={busy === 'retry' ? 'choice' : 'normal'} reason={t('reason.busy')} onPress={retry}>
              {t('common:actions.retry')}
            </TableKey>
          )}
          <div className={styles.title}>
            {v.leave && (
              <TableKey tone="leave" name="leave" state={busy === 'leave' ? 'choice' : busy != null ? 'notSelect' : 'normal'} reason={t('reason.busy')} onPress={() => setAsking(true)}>
                {t('key.leave')}
              </TableKey>
            )}
            <Status v={v} failure={v.pending ? null : failure} missing={missing} />
          </div>
          {user?.gold != null && <Gold gold={user.gold} delta={user.goldDelta} />}
          {user && (
            <div className={styles.mine} role="group" aria-label={t('aria.side', { name: t('side.user'), points: user.points })} data-who="user">
              <Points side={user} />
              <Fan side={user} round={v.round} faces={faces} missing={missing} />
              {missing && <p className={styles.artMissing}>{t('artMissing')}</p>}
              {user.marks[0] && <Bubble state={user.marks[0]} cap={user.cap} />}
              {clock != null && <Countdown left={clock} />}
              <span className={styles.row}>
                <Dealer side={user} />
                <span className={styles.emblem}>
                  <button type="button" data-region aria-label={t('aria.plate', { name: t('side.user') })} onClick={() => setInfo({ who: 'user' })}>
                    <img src={hud('deco_card_game_hud_228')} alt="" draggable={false} />
                  </button>
                </span>
                <Hp side={user} view={v} />
              </span>
            </div>
          )}
          {herSide && (
            <div className={styles.hers} role="group" aria-label={t('aria.side', { name, points: herSide.points })} data-who="character">
              <span className={styles.plate}>
                <button type="button" data-region aria-label={t('aria.plate', { name })} onClick={() => setInfo({ who: 'character' })}>
                  <span className={styles.bar} aria-hidden="true" />
                  <span className={styles.plateName}>{name}</span>
                  <Avatar src={her.head} className={styles.head} />
                </button>
              </span>
              {v.phase === 'shop' ? <Bubble state={herSide.ready ? 'ready' : 'wait'} cap={herSide.cap} /> : herSide.marks[0] && <Bubble state={herSide.marks[0]} cap={herSide.cap} />}
              <Points side={herSide} />
              <span className={styles.row}>
                <Dealer side={herSide} />
                <span className={styles.emblem}>
                  <img src={hud('deco_card_game_hud_228')} alt="" draggable={false} />
                </span>
                <Hp side={herSide} view={v} />
              </span>
            </div>
          )}
        </section>
      )}
      {v.phase === 'round' && <Settle view={v} faces={faces} seats={seats} next={game?.shop_s != null ? 'shop' : null} left={settleLeft} count={count} />}
      {v.phase === 'over' && !final && <Settle view={v} faces={faces} seats={seats} next="over" left={settleLeft} count={count} />}
      {final && (
        <FinalSettle view={v} faces={faces} user={seats.user} winner={game?.winner ?? null} busy={busy != null} onLobby={leave} onAgain={() => press('again')} />
      )}
      {shopping && (
        <ShopPanel game={game} view={v} faces={faces} seats={seats} left={shopLeft} busy={busy} onShop={shop} onLeave={() => setAsking(true)} onInfo={(who, tab) => setInfo({ who, tab })} inert={covered} />
      )}
      {!final && <EffectReport game={game} art={faces?.shop ?? null} held={v.pending != null && user != null} />}
      {v.pending && user && (
        <Pending
          pending={v.pending}
          deck={user.deck}
          faces={faces}
          left={v.phase === 'shop' ? shopLeft : left}
          busy={busy != null}
          onPick={(choice) => shop({ action: 'pick', choice }, 'pick')}
        />
      )}
      {infoSide && (
        <InfoPanel key={info.tab} side={infoSide} seat={seats[info.who]} maxHp={v.maxHp} faces={faces} initialTab={info.tab} onClose={() => setInfo(null)} />
      )}
      {leaving && (
        <div className={styles.leaving} data-region>
          <Dialog
            open
            danger
            title={t('leaving.title')}
            onClose={() => setAsking(false)}
            footer={
              <>
                <Btn variant="secondary" tail="close" kbd="esc" onClick={() => setAsking(false)}>
                  {t('leaving.stay')}
                </Btn>
                <Btn
                  variant="danger"
                  tail="warn"
                  onClick={() => {
                    setAsking(false);
                    leave();
                  }}
                >
                  {t('key.leave')}
                </Btn>
              </>
            }
          >
            <p>{t('leaving.body')}</p>
          </Dialog>
        </div>
      )}
      {failure && (shopping || final || v.pending) && (
        <p className={styles.shopFailure} role="status" data-tone="warn">
          {failure}
        </p>
      )}
    </div>
  );
}

/** A table key's game state: `normal`; `choice` the pressed key while the table answers; `notSelect` the other keys then;
 *  `empty` a key that cannot be pressed now; `out` a key that just went, playing its way out. The game's `Select` (its white
 *  frame and hand) shows under the pointer, on keyboard focus and with `choice`. */
type KeyState = 'normal' | 'choice' | 'notSelect' | 'empty' | 'out';

/** One of the table's keys, built as the game's bar: an end strip outside its inner end, the colour block, the dark stripe
 *  (the yellow key), the light that comes up under the pointer and when pressed, and the select frame with the hand. 停牌 is
 *  the blue bar at the table's lower left, the others the yellow bar at its lower right (抽牌 with the game's looping draw
 *  icon and the bust chance over it), leave the white plate over its top left. A key that cannot be pressed says why. */
function TableKey({ tone, name, state, reason, onPress, children, tip }: {
  tone: 'stand' | 'go' | 'leave';
  name: string;
  state: KeyState;
  reason?: string;
  onPress: () => void;
  children: string;
  tip?: ReactNode;
}) {
  const reasonId = useId();
  const out = state === 'out';
  const disabled = state === 'empty' || state === 'notSelect';
  const icon =
    tone === 'leave' ? 'deco_mainhud_exit_icon' : tone === 'stand' ? 'deco_card_game_hud_14' : null;
  return (
    <span className={styles.key} data-tone={tone} data-state={state} aria-hidden={out || undefined} inert={out || undefined}>
      {!out && tip}
      <button
        type="button"
        data-key={out ? undefined : name}
        data-region={out ? undefined : ''}
        aria-disabled={disabled || undefined}
        aria-busy={state === 'choice' || undefined}
        aria-describedby={disabled && reason ? reasonId : undefined}
        title={disabled ? reason : undefined}
        onClick={() => {
          if (state === 'normal') onPress();
        }}
      >
        {tone !== 'leave' && (
          <>
            <span className={styles.keyCap} data-layer="cap" aria-hidden="true" />
            <span className={styles.keyBar} data-layer="bar" aria-hidden="true" />
            {tone === 'go' && <span className={styles.keyStripe} data-layer="stripe" aria-hidden="true" />}
            <span className={styles.keyLight} data-layer="light" aria-hidden="true" />
            <span className={styles.keySelect} data-layer="select" aria-hidden="true">
              <img src={hud('deco_card_game_hud_06')} alt="" draggable={false} />
            </span>
          </>
        )}
        {name === 'hit' && <DrawLoop />}
        {icon && (
          <span className={styles.keyIcon} aria-hidden="true">
            <img src={hud(icon)} alt="" draggable={false} />
          </span>
        )}
        <span className={styles.keyLabel}>{children}</span>
      </button>
      {disabled && reason && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </span>
  );
}

/** 抽牌's icon, the game's loop: the figure, the card on its yellow square and the three edges of the cards under it. */
function DrawLoop() {
  return (
    <span className={styles.drawLoop} data-layer="loop" aria-hidden="true">
      <img className={styles.drawFigure} src={hud('deco_card_game_hud_02_1')} alt="" draggable={false} />
      <span className={styles.drawEdges}>
        <i />
        <i />
        <i />
      </span>
      <span className={styles.drawCard}>
        <img src={hud('deco_card_game_hud_02_2')} alt="" draggable={false} />
      </span>
    </span>
  );
}

/** Over 抽牌: the chance the next card busts, low, middle or high, as the game's tip (relics not counted, as it says); 牌库已耗尽 or
 *  手牌已满 in its place. Nothing when agentd sends no tip. */
function PickTip({ tip }: { tip: SideView['tip'] }) {
  const { t } = useTranslation('play');
  if (!tip) return null;
  if (tip.kind !== 'bust')
    return (
      <span className={styles.tips} data-tip={tip.kind}>
        {t(tip.kind === 'full' ? 'tip.full' : 'tip.noCards')}
      </span>
    );
  const level = tip.pct < 30 ? 'low' : tip.pct < 60 ? 'mid' : 'high';
  return (
    <span className={styles.tips} data-tip="bust" data-level={level}>
      <span className={styles.tipsIcon} aria-hidden="true">
        <img src={hud('deco_card_game_hud_254')} alt="" draggable={false} />
      </span>
      <span className={styles.tipsName}>
        <b>{t('tip.bust')}</b>
        <small>{t('tip.blessing')}</small>
      </span>
      <b className={styles.tipsPct}>{t('tip.pct', { n: tip.pct })}</b>
    </span>
  );
}

/** The band's title: the round and, while it plays, what losing it costs; under them what happened. A failure in their place. */
function Status({ v, failure, missing }: { v: TableView; failure: string | null; missing: boolean }) {
  const { t } = useTranslation('play');
  if (failure)
    return (
      <p className={styles.status} role="status" data-tone="warn">
        <span className={styles.says}>{failure}</span>
      </p>
    );
  const settled = v.phase === 'round' || v.phase === 'over';
  const says = v.phase !== 'turn' && !v.pending ? t(`status.${v.status}`, { n: v.loss }) : null;
  return (
    <div className={styles.status} role="status" data-settled={settled || undefined} data-status={v.status}>
      {v.phase !== 'none' && <span className={styles.round}>{t('round', { round: v.round })}</span>}
      {(v.phase === 'turn' || v.phase === 'wait') && (
        <span className={styles.stake} data-depth="">
          <span className={styles.warn}>
            {missing ? <Icon name="warn" size={16} /> : <img src={hud('deco_card_game_hud_type_2')} alt="" draggable={false} />}
          </span>
          <span>{t('stake')}</span>
          <img className={styles.stakeCarrot} src={hud('icon_info_04')} alt="" draggable={false} />
          <b>{t('stakeN', { n: v.stake })}</b>
        </span>
      )}
      {says && <span className={styles.says}>{says}</span>}
    </div>
  );
}

/** A side's HP as the game's carrots: kept, at stake this round, just lost, gone. */
function Hp({ side, view }: { side: SideView; view: TableView }) {
  const { t } = useTranslation('play');
  const keep = side.hp - side.atStake;
  const cell = (i: number) => (i < keep ? 'on' : i < side.hp ? 'stake' : i < side.hp + side.lost ? 'lost' : 'off');
  return (
    <span className={styles.hp} role="meter" aria-valuemin={0} aria-valuemax={view.maxHp} aria-valuenow={side.hp} aria-label={t('aria.hp', { hp: side.hp, max: view.maxHp })}>
      {Array.from({ length: view.maxHp }, (_, i) => (
        <i key={i} data-cell={cell(i)} />
      ))}
    </span>
  );
}

/** The seconds left of the user's choice (at 0 agentd stands for them), or of the shop, on the game's table clock. */
function Countdown({ left }: { left: number }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.clock} data-depth="" data-warn={left < 5 || undefined} role="timer" aria-label={t('countdown', { n: left })}>
      <img src={hud('deco_card_game_hud_33_1')} alt="" draggable={false} />
      <b aria-hidden="true">{left}</b>
    </span>
  );
}

/** 先手: the game's yellow flag chip by the side that reveals first this round. */
function Dealer({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  if (!side.dealer) return null;
  return (
    <span className={styles.flag} role="img" aria-label={t('dealer')}>
      <img src={hud('deco_card_game_hud_222')} alt="" draggable={false} />
      <img src={hud('deco_card_game_hud_29')} alt="" draggable={false} />
    </span>
  );
}

/** What a side's hand came to, or in the shop whether she is done choosing, as the game's state bubble over the cards: its
 *  shadow, its plate and rim in the state's colour, the state's icon. */
const BUBBLE: Readonly<Record<Mark | 'ready' | 'wait', string>> = {
  bust: 'deco_card_game_hud_254',
  stood: 'deco_card_game_hud_255',
  twentyOne: 'deco_card_game_hud_257',
  ready: 'deco_card_game_hud_251',
  wait: 'deco_card_game_hud_252',
};

function Bubble({ state, cap }: { state: Mark | 'ready' | 'wait'; cap: number }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.bubble} data-state={state}>
      <span className={styles.bubbleShadow} data-layer="shadow" aria-hidden="true" />
      <span className={styles.bubblePlate} data-layer="plate" aria-hidden="true" />
      <span className={styles.bubbleRim} data-layer="rim" aria-hidden="true" />
      <img src={hud(BUBBLE[state])} alt="" draggable={false} />
      <span className={styles.bubbleText}>{state === 'ready' || state === 'wait' ? t(`shop.${state}`) : t(`mark.${state}`, { n: cap })}</span>
    </span>
  );
}

/** A side's points on the game's score plate: its light round it, the fill rising towards this round's cap, all lit at the
 *  cap and pink past it (each state comes in with its own flash), the extra points the settle adds on the tag at its corner,
 *  the cap under it. */
function Points({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  const fill = Math.max(0, Math.min(1, side.cap > 0 ? side.points / side.cap : 0));
  const state = side.marks.includes('bust') ? 'bust' : side.points === side.cap ? 'full' : 'normal';
  return (
    <span className={styles.score} data-point={state}>
      <span className={styles.scoreBox} style={{ '--score-fill': `${fill * 100}%` } as CSSProperties}>
        <span className={styles.scoreGlow} data-layer="glow" aria-hidden="true" />
        <span key={state} className={styles.scoreFill} />
        {state === 'full' && <span className={styles.scoreBurst} aria-hidden="true" />}
        <b className={styles.points} aria-hidden="true">
          {side.points}
        </b>
        {side.extra > 0 && (
          <span className={styles.extra} data-layer="extra">
            +{side.extra}
          </span>
        )}
      </span>
      <span className={styles.cap}>{t('cap', { n: side.cap })}</span>
    </span>
  );
}

/** The user's gold in the game's wallet bar, with what the last step changed; only theirs moves, as in the game. */
function Gold({ gold, delta }: { gold: number; delta: number }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.gold} role="img" aria-label={t('shop.goldHave', { n: gold })}>
      <span className={styles.coin}>
        <img src={hud('icon_shopmain_15')} alt="" draggable={false} />
      </span>
      {delta !== 0 && (
        <span className={styles.goldDelta} data-down={delta < 0 || undefined} aria-hidden="true">
          {delta > 0 ? `+${delta}` : delta}
        </span>
      )}
      <b aria-hidden="true">{gold}</b>
    </span>
  );
}

/** The user's cards held as a fan about a point under the screen's edge, always the game's 2D cards (an enhanced card in its
 *  enhance's look); a dealt card comes down from the table and turns over. Nothing in the slots until the art reads, and
 *  each card's name in words when the app has no card art (the page says so). */
function Fan({ side, round, faces, missing }: { side: SideView; round: number; faces: CardFaces | null; missing: boolean }) {
  const { t } = useTranslation('play');
  const n = side.cards.length;
  const first = n - side.fresh;
  // Spread narrows as the hand grows, so six cards stay as wide as four would.
  const step = n > 1 ? Math.min(9, 34 / (n - 1)) : 0;
  return (
    <ol className={styles.fan} aria-label={t('aria.handUser')}>
      {side.cards.map((c, i) => {
        const label = cardLabel(c, faces);
        return (
          <li
            key={`${round}-${i}-${c.suit}${c.rank}${c.enh ?? ''}`}
            className={styles.slot}
            data-fresh={(faces && i >= first) || undefined}
            style={{ '--a': `${(i - (n - 1) / 2) * step}deg`, '--n': i - first } as CSSProperties}
          >
            {faces ? (
              <span className={styles.flip}>
                <span className={styles.front}>
                  <GameCardFace card={c} faces={faces} label={label} />
                </span>
                <span className={styles.rear} aria-hidden="true">
                  <GameCardBack faces={faces} enh={c.enh} />
                </span>
              </span>
            ) : (
              missing && <span className={styles.named}>{label}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
