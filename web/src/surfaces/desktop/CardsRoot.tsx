import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardFaces, type CardsSeat } from '../../bridge';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { bridgeFailure } from '../../domain/errorText';
import { Btn } from '../../ui/Btn';
import { Dialog } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { useCountdown } from '../../ui/useCountdown';
import { actOn, leaveGame, readTable, shopOn, startGame, TABLE_EVENT, type ShopAction, type WireGame, type WireTable, type Who } from './cards/api';
import { hud, useCardArt } from './cards/gameUi';
import { tableView, type Key, type KeyView, type Mark, type SideView, type TableView } from './cards/model';
import { tableStyle } from './cards/table';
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
import { reasonText } from './reason';
import styles from './CardsRoot.module.css';

/** The table read on open and again at each step agentd announces on /feed, its own (a choice timed out, her lone turn) as well;
 *  each step's reply replaces it, a failed step says why and reads it again. An answer to a request older than the latest one is
 *  dropped. */
function useTable() {
  const { t } = useTranslation('play');
  const [game, setGame] = useState<WireGame | null>(null);
  const [read, setRead] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** The step whose request is out: a key, `leave`, `retry` or a shop step. */
  const [busy, setBusy] = useState<string | null>(null);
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
      if (readFailed.current) setFailure(null);
      readFailed.current = false;
    } catch (e) {
      if (mine !== asked.current) return;
      readFailed.current = true;
      setFailure(t('error.read', { reason: reasonText(e) }));
    }
  }, [t]);
  useEffect(() => {
    void reread();
    return getBridge().feed.subscribe((e) => e.event === TABLE_EVENT && void reread(), () => void reread());
  }, [reread]);

  const run = async (key: string, call: () => Promise<WireTable>) => {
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
      const { code } = bridgeFailure(e);
      setFailure(code === 'no_game' ? t('error.noGame') : code === 'illegal_action' ? t('error.illegal') : t('error.other', { reason: reasonText(e) }));
      void reread();
    } finally {
      running.current = false;
      setBusy(null);
    }
  };
  const press = (key: Key) => void run(key, key === 'start' || key === 'again' ? startGame : () => actOn(key));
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

/** Her seat's name, head and portrait from the character list, read again when the current character changes; this overlay gets no
 *  desktop state. */
function useHer(): Seat | null {
  const [runtime] = useRuntimeSnapshot();
  const current = runtime?.character.current;
  const [her, setHer] = useState<Seat | null>(null);
  useEffect(() => {
    let alive = true;
    getBridge().character.list().then(
      (list) => {
        const c = list.find((e) => e.active);
        if (alive) setHer(c ? { name: c.name, head: c.head, theme: c.portrait } : null);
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

/** `stack.html#/cards`: 和角色打牌 over her table, which the renderer draws under her in the lower middle of the screen with
 *  the desktop on both sides, laid out as the game's table HUD sized to the table. A settled round shows its summary until agentd
 *  moves on; between rounds the shop covers the table until the user is done, and a choice agentd waits for opens over
 *  everything. Only the keys and plates take the pointer. */
export function CardsRoot() {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const { game, read, failure, stale, busy, press, shop, retry, leave } = useTable();
  const [seat, setSeat] = useState<CardsSeat | null>(null);
  useEffect(() => getBridge().cards.onSeat(setSeat), []);
  const page = usePage();
  const { faces, missing } = useCardArt();
  const her = useHer() ?? { name: t('side.character') };
  const name = her.name;
  const seats: Record<Who, Seat> = { user: { name: t('side.user') }, character: her };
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
  const shelf = user?.ready ? null : game?.shop;
  // agentd ends the last round's summary; then the game's result shows.
  const final = v.phase === 'over' && game?.settle_left_s == null;
  const count = game?.settle_count_s ?? null;
  const infoSide = info && v.sides?.[info.who];
  // Under an open dialog the table and the shop take no focus and no clicks.
  const covered = v.pending != null || infoSide != null || leaving;
  const clock = v.phase === 'shop' ? shopLeft : left;
  const stand = useOut(v.stand, OUT_MS);
  const keyOf = (k: KeyView, out = false) => (
    <TableKey
      key={k.key}
      tone={k.key === 'stand' ? 'stand' : 'go'}
      name={k.key}
      state={out ? 'out' : busy === k.key ? 'choice' : busy != null ? 'notSelect' : !read || !k.enabled ? 'empty' : 'normal'}
      reason={busy != null || !read ? t('reason.busy') : t('reason.notNow')}
      onPress={() => press(k.key)}
      tip={k.key === 'hit' && user ? <PickTip side={user} /> : null}
    >
      {t(`key.${k.key}`)}
    </TableKey>
  );
  return (
    <div ref={ref} className={styles.root} style={BACKDROP_STYLE} data-surface-root="cards" data-theme="dark" data-phase={v.phase} data-status={v.status} data-art={missing ? 'missing' : undefined}>
      {!shelf && !final && (
        <section className={styles.hud} aria-label={t('aria.table')} style={seat ? tableStyle(seat, page) : undefined} inert={covered || undefined}>
          {!failure || !stale ? (
            // The main key first: it leads the tab order.
            <>
              {v.main && keyOf(v.main)}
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
          {user && <Gold gold={user.gold} delta={user.goldDelta} />}
          {user && (
            <div className={styles.mine} role="group" aria-label={t('aria.side', { name: t('side.user'), points: user.points })} data-who="user">
              <Points side={user} />
              <Fan side={user} round={v.round} faces={faces} missing={missing} />
              {missing && <p className={styles.artMissing}>{t('artMissing')}</p>}
              {user.mark && <Bubble state={user.mark} cap={user.cap} />}
              {(v.phase === 'turn' || v.phase === 'shop') && clock != null && <Countdown left={clock} />}
              <span className={styles.row}>
                {game?.dealer === 'user' && <Dealer />}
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
              {v.phase === 'shop' ? <Bubble state={herSide.ready ? 'ready' : 'wait'} cap={herSide.cap} /> : herSide.mark && <Bubble state={herSide.mark} cap={herSide.cap} />}
              <Points side={herSide} />
              <span className={styles.row}>
                {game?.dealer === 'character' && <Dealer />}
                <span className={styles.emblem}>
                  <img src={hud('deco_card_game_hud_228')} alt="" draggable={false} />
                </span>
                <Hp side={herSide} view={v} />
              </span>
            </div>
          )}
        </section>
      )}
      {(v.phase === 'round' || (v.phase === 'over' && !final)) && (
        <Settle view={v} faces={faces} seats={seats} next={v.phase === 'over' ? 'over' : game?.shop_s != null ? 'shop' : null} left={settleLeft} count={count} />
      )}
      {final && user && (
        <FinalSettle me={user} faces={faces} user={seats.user} winner={game?.winner ?? null} busy={busy != null} onLobby={leave} onAgain={() => press('again')} />
      )}
      {shelf && v.sides && (
        <ShopPanel shop={shelf} round={v.round} maxHp={v.maxHp} sides={v.sides} faces={faces} seats={seats} left={shopLeft} busy={busy} onShop={shop} onLeave={() => setAsking(true)} onInfo={(who, tab) => setInfo({ who, tab })} inert={covered} />
      )}
      {!final && <EffectReport game={game} art={faces?.shop ?? null} held={v.pending != null} />}
      {v.pending && user && (
        <Pending
          pending={v.pending}
          deck={user.deck}
          faces={faces}
          left={clock}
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
      {failure && (shelf || final || v.pending) && (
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

/** One of the table's keys, built as the game's bar: 停牌 the blue one at the table's lower left, `go` the yellow one at its lower
 *  right, leave the white plate over its top left. A key that cannot be pressed says why. */
function TableKey({ tone, name, state, reason, onPress, children, tip }: {
  tone: 'stand' | 'go' | 'leave';
  name: string;
  state: KeyState;
  reason: string;
  onPress: () => void;
  children: string;
  tip?: ReactNode;
}) {
  const reasonId = useId();
  const out = state === 'out';
  const disabled = state === 'empty' || state === 'notSelect';
  const icon = tone === 'leave' ? 'deco_mainhud_exit_icon' : tone === 'stand' ? 'deco_card_game_hud_14' : null;
  return (
    <span className={styles.key} data-tone={tone} data-state={state} aria-hidden={out || undefined} inert={out || undefined}>
      {!out && tip}
      <button
        type="button"
        data-key={out ? undefined : name}
        data-region={out ? undefined : ''}
        aria-disabled={disabled || undefined}
        aria-busy={state === 'choice' || undefined}
        aria-describedby={disabled ? reasonId : undefined}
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
      {disabled && (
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

/** Over 抽牌: the chance the next card busts, relics not counted, or why there is none to draw. */
function PickTip({ side: { pick_tip: tip, bust_pct: pct } }: { side: SideView }) {
  const { t } = useTranslation('play');
  if (tip !== 'bust')
    return (
      <span className={styles.tips} data-tip={tip}>
        {t(tip === 'full' ? 'tip.full' : 'tip.noCards')}
      </span>
    );
  const level = pct < 30 ? 'low' : pct < 60 ? 'mid' : 'high';
  return (
    <span className={styles.tips} data-tip="bust" data-level={level}>
      <span className={styles.tipsIcon} aria-hidden="true">
        <img src={hud('deco_card_game_hud_254')} alt="" draggable={false} />
      </span>
      <span className={styles.tipsName}>
        <b>{t('tip.bust')}</b>
        <small>{t('tip.blessing')}</small>
      </span>
      <b className={styles.tipsPct}>{t('tip.pct', { n: pct })}</b>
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

/** 先手: by the side that reveals first this round. */
function Dealer() {
  const { t } = useTranslation('play');
  return (
    <span className={styles.flag} role="img" aria-label={t('dealer')}>
      <img src={hud('deco_card_game_hud_222')} alt="" draggable={false} />
      <img src={hud('deco_card_game_hud_29')} alt="" draggable={false} />
    </span>
  );
}

/** What a side's hand came to, or in the shop whether she is done choosing, as the game's state bubble over the cards. */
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

/** A side's points on the game's score plate, the fill rising towards this round's cap. */
function Points({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  const state = side.mark === 'bust' ? 'bust' : side.points === side.cap ? 'full' : 'normal';
  return (
    <span className={styles.score} data-point={state}>
      <span className={styles.scoreBox} style={{ '--score-fill': `${Math.min(1, side.points / side.cap) * 100}%` } as CSSProperties}>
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

/** The user's cards held as a fan about a point under the screen's edge; a dealt card comes down from the table and turns over.
 *  Nothing in the slots until the art reads, and each card's name in words when the app has no card art. */
function Fan({ side, round, faces, missing }: { side: SideView; round: number; faces: CardFaces | null; missing: boolean }) {
  const { t } = useTranslation('play');
  const n = side.hand.length;
  const first = n - side.fresh;
  // Spread narrows as the hand grows, so six cards stay as wide as four would.
  const step = n > 1 ? Math.min(9, 34 / (n - 1)) : 0;
  return (
    <ol className={styles.fan} aria-label={t('aria.handUser')}>
      {side.hand.map((c, i) => {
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
