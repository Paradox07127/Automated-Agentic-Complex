import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardFaces, type CardsSeat } from '../../bridge';
import { bridgeFailure, canReadAgain } from '../../domain/errorText';
import { Confirm } from '../../shell/feedback';
import { Icon } from '../../ui/Icon';
import { useCountdown } from '../../ui/useCountdown';
import { actOn, leaveGame, openTable, readTable, shopOn, startGame, TABLE_EVENT, type ShopAction, type WireGame, type WireTable, type Who } from './cards/api';
import { hud, useCardArt } from './cards/gameUi';
import { tableView, type Key, type KeyView, type Mark, type SideView, type TableView } from './cards/model';
import { tableStyle } from './cards/table';
import { EffectReport } from './cards/EffectReport';
import { InfoPanel, type Tab } from './cards/InfoPanel';
import { Pending } from './cards/Pending';
import { Settle } from './cards/Settle';
import { Avatar } from './cards/Avatar';
import { FinalSettle } from './cards/FinalSettle';
import { ShopPanel } from './cards/ShopPanel';
import { cardLabel, Carrots, GameKey } from './cards/art';
import { GameCardBack, GameCardFace } from './GameCard';
import { useTableSeats } from './cards/useTableSeats';
import { TableKey } from './cards/TableKey';
import { CardRoomView } from './cards/CardRoomView';
import { useOut } from './hooks/useOut';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import styles from './CardsRoot.module.css';

/** The table, read on open and at each step agentd announces on /feed; an answer to a request older than the latest one is dropped. */
function useTable() {
  const { t } = useTranslation('play');
  const [game, setGame] = useState<WireTable['game']>(null);
  const [read, setRead] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** Whether 重试 can bring the table after a failed read; agentd's return reads it by itself. */
  const [helps, setHelps] = useState(false);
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
      setHelps(canReadAgain(e));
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
      setFailure(code === 'no_game' ? t('error.noGame') : code === 'illegal_action' ? t('error.illegal') : code === 'invalid_pattern' ? t('ddz.invalid')
        : code === 'cannot_beat' ? t('ddz.weaker') : t('error.other', { reason: reasonText(e) }));
      void reread();
    } finally {
      running.current = false;
      setBusy(null);
    }
  };
  const press = (key: Key) => {
    if (key === 'again') {
      if (!game || !('dealer' in game)) return;
      const { guests, level } = game;
      void run(key, () => startGame({ players: guests?.length === 2 ? 4 : guests?.length === 1 ? 3 : 2, level }));
    } else void run(key, key === 'start' ? openTable : () => actOn(key));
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
  return { game, read, failure, helps, stale, busy, press, shop, retry, run, leave: () => void run('leave', leaveGame) };
}

/** The HUD pieces the stylesheet lays as backgrounds, masks and frames, each as `--<game name>`. */
const BACKDROPS = [
  'deco_card_game_hud_232', 'deco_card_game_hud_229', 'deco_card_game_hud_230', 'deco_card_game_hud_235', 'deco_card_game_hud_234',
  'deco_card_game_hud_39', 'deco_card_game_hud_03', 'deco_card_game_hud_04', 'deco_card_game_hud_237', 'deco_card_game_hud_259',
  'deco_card_game_hud_248', 'deco_card_game_hud_249', 'deco_card_game_hud_250', 'icon_info_04', 'icon_info_04_1', 'icon_info_04_2',
  'common_head_shadow_bg', 'deco_card_game_hud_171', 'bg_shop_discount_tag', 'bg_shopmain_deco_9',
];
const BACKDROP_STYLE = Object.fromEntries(BACKDROPS.map((n) => [`--${n}`, `url("${hud(n)}")`])) as CSSProperties;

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

/** `stack.html#/cards`: 和角色打牌 over her table, which the renderer draws. Only the keys and plates take the pointer. */
export function CardsRoot() {
  const [seat, setSeat] = useState<CardsSeat | null>(null);
  useEffect(() => getBridge().cards.onSeat(setSeat), []);
  const page = usePage();
  const { faces, missing } = useCardArt();
  const display = { faces, missing, position: seat ? tableStyle(seat, page) : undefined };
  const table = useTable();
  const game = table.game;
  if (game && 'mode' in game) return <CardRoomView {...display} backdrops={BACKDROP_STYLE} room={game} run={table.run} busy={table.busy !== null || table.stale}
    failure={table.failure} retry={table.retry} leave={table.leave} />;
  return <TwentyOne {...display} {...table} game={game} />;
}

function TwentyOne({ faces, missing, position, game, read, failure, helps, stale, busy, press, shop, retry, leave, run }:
  Omit<ReturnType<typeof useTable>, 'game'> & ReturnType<typeof useCardArt> & { game: WireGame | null; position: CSSProperties | undefined }) {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const seats = useTableSeats(game?.guests);
  const her = seats.character;
  const name = her.name;
  const settleLeft = useCountdown(game?.settle_left_s == null ? null : Math.ceil(game.settle_left_s));
  const [info, setInfo] = useState<{ who: Who; tab?: Tab | undefined } | null>(null);
  const [asking, setAsking] = useState(false);
  const v = tableView(game);
  // A game still being played is lost by leaving, so 离场 asks first.
  const leaving = asking && v.leave;
  useEffect(() => {
    if (!v.leave) setAsking(false);
  }, [v.leave]);
  useRegions(ref);
  const user = v.sides?.user;
  const herSide = v.sides?.character;
  const shelf = user?.ready ? null : game?.shop;
  // agentd ends the last round's summary; then the game's result shows.
  const final = v.phase === 'over' && game?.settle_left_s == null;
  // The details must not cover a new phase or choice.
  useEffect(() => setInfo(null), [v.phase, v.pending != null, final]);
  const count = game?.settle_count_s ?? null;
  const infoSide = info && v.sides?.[info.who];
  // Under an open dialog the table and the shop take no focus and no clicks.
  const covered = v.pending != null || infoSide != null || leaving;
  const stand = useOut(v.stand, OUT_MS);
  const keyOf = (k: KeyView, out = false) => (
    <TableKey
      key={k.key}
      tone={k.key === 'stand' ? 'stand' : 'go'}
      draw={k.key === 'hit'}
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
        <section className={styles.hud} aria-label={t('aria.table')} style={position} inert={covered || undefined}>
          {!failure || !stale ? (
            // The main key first: it leads the tab order.
            <>
              {v.main && keyOf(v.main)}
              {stand.shown && keyOf(stand.shown, stand.out)}
            </>
          ) : helps && (
            <TableKey tone="go" state={busy === 'retry' ? 'choice' : 'normal'} reason={t('reason.busy')} onPress={retry}>
              {t('common:actions.retry')}
            </TableKey>
          )}
          <div className={styles.title}>
            {v.leave && (
              <TableKey tone="leave" state={busy === 'leave' ? 'choice' : busy != null ? 'notSelect' : 'normal'} reason={t('reason.busy')} onPress={() => setAsking(true)}>
                {t('key.leave')}
              </TableKey>
            )}
            <Status v={v} failure={v.pending ? null : failure} missing={missing} />
          </div>
          {user && <Gold gold={user.gold} delta={user.goldDelta} />}
          {v.sides?.guest1 && <div className={styles.guests}>
            {[v.sides.guest1, v.sides.guest2].map(s => s && <span key={s.who} className={styles.plate} data-who={s.who}>
              <button type="button" data-region title={seats[s.who].name} onClick={() => setInfo({ who: s.who })}>
                {seats[s.who].head && <Avatar src={seats[s.who].head} className={styles.head} />}
                <span className={styles.plateName}>{seats[s.who].name}</span>
                {game?.dealer === s.who && <Dealer />}
                {s.hp ? <>
                  <Hp side={s} view={v} />
                  <b>{s.mark ? t(`mark.${s.mark}`, { n: s.cap }) : s.points}</b>
                </> : t('settle.out')}
              </button>
            </span>)}
          </div>}
          {user && (
            <div className={styles.mine} role="group" aria-label={t('aria.side', { name: t('side.user'), points: user.points })} data-who="user">
              <Points side={user} />
              <Fan side={user} round={v.round} faces={faces} missing={missing} />
              {missing && <p className={styles.artMissing}>{t('artMissing')}</p>}
              {user.mark && <Bubble state={user.mark} cap={user.cap} />}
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
        <Settle view={v} faces={faces} seats={seats} next={v.phase === 'over' ? 'over' : 'shop'} left={settleLeft} count={count} />
      )}
      {final && user && (
        <FinalSettle me={user} faces={faces} user={seats.user} winner={game?.winner ?? null} rank={game?.user_place ?? null}
          busy={busy != null || stale} onLobby={() => void run('lobby', openTable)} onAgain={() => press('again')} />
      )}
      {shelf && v.sides && (
        <ShopPanel shop={shelf} round={v.round} maxHp={v.maxHp} sides={v.sides} faces={faces} seats={seats} busy={busy ?? (stale ? 'stale' : null)} onShop={shop} onLeave={() => setAsking(true)} onInfo={(who, tab) => setInfo({ who, tab })} inert={covered} />
      )}
      {!final && <EffectReport game={game} art={faces?.shop ?? null} held={v.pending != null} />}
      {v.pending && user && (
        <Pending
          pending={v.pending}
          deck={user.deck}
          faces={faces}
          busy={busy != null || stale}
          onPick={(choice) => shop({ action: 'pick', choice }, 'pick')}
        />
      )}
      {infoSide && (
        <InfoPanel key={info.tab} side={infoSide} seat={seats[info.who]} maxHp={v.maxHp} faces={faces} initialTab={info.tab} onClose={() => setInfo(null)} />
      )}
      {leaving && (
        <div className={styles.leaving} data-region>
          <Confirm
            danger
            title={t('leaving.title')}
            note={t('leaving.body')}
            cancelLabel={t('leaving.stay')}
            confirmLabel={t('key.leave')}
            onCancel={() => setAsking(false)}
            onConfirm={() => {
              setAsking(false);
              leave();
            }}
          />
        </div>
      )}
      {failure && (shelf || final || v.pending) && (
        <div className={styles.shopFailure} role="status" data-tone="warn" data-region>
          {failure}
          {stale && <GameKey label={t('common:actions.retry')} busy={busy === 'retry'} off={null} onPress={retry} />}
        </div>
      )}
    </div>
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
  const says = v.sides?.guest1
    ? v.phase === 'wait' ? t(v.sides.user.hp ? 'group.wait' : 'group.watch') : null
    : v.phase !== 'turn' && !v.pending ? t(`status.${v.status}`, { n: v.loss }) : null;
  return (
    <div className={styles.status} role="status" data-settled={settled || undefined} data-status={v.status}>
      {v.phase !== 'none' && <span className={styles.round}>{t('round', { round: v.round })}</span>}
      {(v.phase === 'turn' || v.phase === 'wait') && (
        <span className={styles.stake}>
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
      <Carrots max={view.maxHp} cell={cell} />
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
