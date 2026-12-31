import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardsSeat } from '../../bridge';
import { bridgeFailure, canReadAgain } from '../../domain/errorText';
import { Confirm } from '../../shell/feedback';
import { useCountdown } from '../../ui/useCountdown';
import { actOn, leaveGame, openTable, readTable, shopOn, startGame, TABLE_EVENT, type ShopAction, type WireGame, type WireTable, type Who } from './cards/api';
import { hud, useCardArt } from './cards/gameUi';
import { tableView, type Key } from './cards/model';
import { tableStyle } from './cards/table';
import { EffectReport } from './cards/EffectReport';
import { CardsStill } from './cards/cardLayers';
import { InfoPanel, type Tab } from './cards/InfoPanel';
import { Pending } from './cards/Pending';
import { Settle } from './cards/Settle';
import { FinalSettle } from './cards/FinalSettle';
import { ShopPanel } from './cards/ShopPanel';
import { useTableSeats } from './cards/useTableSeats';
import { CardRoomView } from './cards/CardRoomView';
import { GameKey } from './cards/art';
import { TwentyOneTable } from './cards/TwentyOneTable';
import { Tutorial } from './cards/Tutorial';
import { useSoundSettings, useTwentyOneSound } from './cards/sound';
import { useActiveCharacter } from './hooks/useActiveCharacter';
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
  /** The last read sent. */
  const reading = useRef<Promise<void> | null>(null);

  const reread = useCallback(() => (reading.current = (async () => {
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
  })()), [t]);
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
      // A newer read brings what the step led to: the keys wait for it.
      else for (let last = null; last !== reading.current;) await (last = reading.current);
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
  'deco_card_game_hud_232', 'deco_card_game_hud_229', 'deco_card_game_hud_230', 'deco_card_game_hud_235',
  'deco_card_game_hud_248', 'deco_card_game_hud_249', 'deco_card_game_hud_250', 'icon_info_04', 'icon_info_04_1', 'icon_info_04_2',
  'common_head_shadow_bg', 'deco_card_game_hud_171', 'bg_shop_discount_tag', 'bg_shopmain_deco_9', 'bg_shopmain_deco_34', 'bg_shopmain_deco_38',
];
const BACKDROP_STYLE = Object.fromEntries(BACKDROPS.map((n) => [`--${n}`, `url("${hud(n)}")`])) as CSSProperties;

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
  useSoundSettings();
  if (game && 'mode' in game) return <CardRoomView {...display} backdrops={BACKDROP_STYLE} room={game} run={table.run} busy={table.busy !== null || table.stale} leaving={table.busy !== null}
    failure={table.failure} retry={table.stale ? table.retry : null} leave={table.leave} />;
  return <TwentyOne {...display} {...table} game={game} />;
}

/** Whether the settled cards still lie open on the table: until `settle_shown_s` before the summary ends. */
function useLaying(game: WireGame | null): boolean {
  const wait = game?.settle_left_s == null ? 0 : Math.max(0, game.settle_left_s - game.settle_shown_s);
  const [opened, setOpened] = useState<WireGame | null>(null);
  useEffect(() => {
    if (!wait) return;
    const timer = setTimeout(() => setOpened(game), wait * 1000);
    return () => clearTimeout(timer);
  }, [game, wait]);
  return wait > 0 && opened !== game;
}

/** While `decide_s` of a new step runs, the table still shows what it showed: every choice is made, no card has moved yet. */
function useDecided(game: WireGame | null): { shown: WireGame | null; before: WireGame | null; deciding: boolean } {
  const [state, setState] = useState({ shown: game, before: null as WireGame | null, deciding: false });
  const shown = useRef(game);
  /** The step that waits, and when its cards move. */
  const waiting = useRef<{ step: string; until: number } | null>(null);
  useLayoutEffect(() => {
    const last = shown.current;
    const show = (next: WireGame | null) => {
      // A second read of one step keeps what the table showed before the step.
      const same = !!last && !!next && stepOf(last) === stepOf(next);
      shown.current = next;
      waiting.current = null;
      setState((s) => ({ shown: next, before: same ? s.before : last, deciding: false }));
    };
    if (!game?.decide_s || !last || stepOf(last) === stepOf(game)) return show(game);
    const step = stepOf(game);
    if (waiting.current?.step !== step) waiting.current = { step, until: Date.now() + game.decide_s * 1000 };
    const wait = Math.max(0, waiting.current.until - Date.now());
    setState((s) => ({ ...s, deciding: true }));
    // The summary's time runs during the wait too.
    const timer = setTimeout(() => show(game.settle_left_s == null ? game : { ...game, settle_left_s: Math.max(0, game.settle_left_s - wait / 1000) }), wait);
    return () => clearTimeout(timer);
  }, [game]);
  return state;
}

const stepOf = (g: WireGame) => JSON.stringify([g.round, g.turn, g.phase, g.events]);

function TwentyOne({ faces, missing, position, game: latest, read, failure, helps, stale, busy, press, shop, retry, leave, run }:
  Omit<ReturnType<typeof useTable>, 'game'> & ReturnType<typeof useCardArt> & { game: WireGame | null; position: CSSProperties | undefined }) {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const { shown: game, before, deciding } = useDecided(latest);
  const [helping, setHelping] = useState(false);
  const seats = useTableSeats(game?.guests);
  useTwentyOneSound(game, useActiveCharacter()?.id);
  const settleLeft = useCountdown(game?.settle_left_s == null ? null : Math.ceil(game.settle_left_s));
  const [info, setInfo] = useState<{ who: Who; tab?: Tab | undefined } | null>(null);
  const [asking, setAsking] = useState(false);
  const [folded, setFolded] = useState(false);
  const laying = useLaying(game);
  const v = tableView(game, before);
  // A game still being played is lost by leaving, so 离场 asks first.
  const leaving = asking && v.leave;
  useEffect(() => {
    if (!v.leave) setAsking(false);
  }, [v.leave]);
  useRegions(ref);
  const user = v.sides?.user;
  const shelf = user?.ready ? null : game?.shop;
  // agentd ends the last round's summary; then the game's result shows.
  const final = v.phase === 'over' && game?.settle_left_s == null;
  // The summary has the table to itself, as in the game, once the round's last cards have lain open.
  const settling = !laying && (v.phase === 'round' || (v.phase === 'over' && !final));
  // The details and the tutorial must not cover a new phase, a choice or the summary.
  useEffect(() => {
    setInfo(null);
    setHelping(false);
    setFolded(false);
  }, [v.phase, v.pending != null, final, settling]);
  const count = game?.settle_count_s ?? null;
  const infoSide = info && v.sides?.[info.who];
  // Under an open dialog the table and the shop take no focus and no clicks.
  const covered = v.pending != null || infoSide != null || leaving || helping;
  const veil = helping ? 'guide' : leaving ? 'leave' : infoSide || (v.pending && !folded) ? 'panel' : undefined;
  return (
    <div ref={ref} className={styles.root} style={BACKDROP_STYLE} data-surface-root="cards" data-theme="dark" data-phase={v.phase} data-status={v.status} data-art={missing ? 'missing' : undefined}>
      <CardsStill value={veil !== undefined}>
        <div className={styles.under} data-veil={veil} inert={covered || undefined}>
          {!shelf && !final && !settling && (
            <section className={styles.hud} aria-label={t('aria.table')} style={position}>
              <TwentyOneTable view={laying ? { ...v, main: null } : v} game={game} seats={seats} faces={faces} missing={missing} busy={busy ?? (deciding ? 'decide' : null)} deciding={deciding} read={read} failure={failure}
                retry={failure && stale ? (helps ? retry : null) : undefined} onKey={press} onLeave={() => setAsking(true)} onInfo={(who, tab) => setInfo({ who, tab })} onHelp={() => setHelping(true)} />
            </section>
          )}
          {settling && (
            <Settle view={v} faces={faces} seats={seats} next={v.phase === 'over' ? 'over' : 'shop'} left={settleLeft} count={count} />
          )}
          {final && user && (
            <FinalSettle sides={v.sides!} faces={faces} seats={seats} winner={game?.winner ?? null} rank={game?.user_place ?? null} places={game?.places ?? {}}
              busy={busy != null || stale} onLobby={() => void run('lobby', openTable)} onAgain={() => press('again')} />
          )}
          {shelf && v.sides && (
            <ShopPanel shop={shelf} events={game?.events ?? []} round={v.round} maxHp={v.maxHp} sides={v.sides} faces={faces} seats={seats} busy={busy ?? (stale || deciding ? 'stale' : null)} onShop={shop} onLeave={() => setAsking(true)} onInfo={(who, tab) => setInfo({ who, tab })} onHelp={() => setHelping(true)} />
          )}
          {!final && <EffectReport game={game} faces={faces} held={v.pending != null} names={seats} />}
        </div>
      </CardsStill>
      {helping && <Tutorial mode="blackjack" onClose={() => setHelping(false)} />}
      {v.pending && user && (
        <Pending
          pending={v.pending}
          deck={user.deck}
          faces={faces}
          busy={busy != null || stale || deciding}
          onPick={(choice) => shop({ action: 'pick', choice }, 'pick')}
          folded={folded}
          onFold={setFolded}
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
      {failure && (shelf || final || settling || v.pending) && (
        <div className={styles.shopFailure} role="status" data-tone="warn" data-region>
          {failure}
          {stale && <GameKey label={t('common:actions.retry')} busy={busy === 'retry'} off={null} onPress={retry} />}
        </div>
      )}
    </div>
  );
}
