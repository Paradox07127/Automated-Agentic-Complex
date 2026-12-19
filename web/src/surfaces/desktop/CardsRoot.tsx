import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardFaces, type CardsSeat } from '../../bridge';
import { AgentdCallError } from '../../bridge/agentd';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { failureText } from '../../domain/errorText';
import { actOn, leaveGame, readTable, shopOn, startGame, type ShopAction, type WireGame, type WireTable, type Who } from './cards/api';
import { CardBack, CardFace, rankText } from './cards/Card';
import { hud, useCardArt } from './cards/gameUi';
import { useCountdown, useTableChanges } from './cards/live';
import { ACTION_OF, tableView, type Key, type Mark, type SideView, type TableView } from './cards/model';
import { tableOf } from './cards/table';
import { stepFailure } from './cards/usePlayTable';
import { EffectReport } from './cards/EffectReport';
import { InfoPanel } from './cards/InfoPanel';
import { Pending } from './cards/Pending';
import { Settle } from './cards/Settle';
import { ShopPanel } from './cards/ShopPanel';
import { GameCardBack, GameCardFace } from './GameCard';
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

  const reread = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const table = await readTable();
      if (mine !== asked.current) return;
      setGame(table.game);
      setRead(true);
    } catch (e) {
      const reason = e instanceof AgentdCallError ? failureText(e).text : String(e);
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
    setFailure(null);
    void reread();
  };
  return { game, read, failure, busy, press, shop, retry, leave: () => void run('leave', leaveGame) };
}

/** Her name and head from the character list, read again when the current character changes; this overlay gets no desktop
 *  state. */
function useHer(): { name: string; head?: string | undefined } | null {
  const [runtime] = useRuntimeSnapshot();
  const current = runtime?.character.current;
  const [her, setHer] = useState<{ name: string; head?: string | undefined } | null>(null);
  useEffect(() => {
    let alive = true;
    getBridge()
      .character.list()
      .then(
        (list) => {
          const c = list.find((e) => e.active);
          if (alive) setHer(c ? { name: c.name, head: c.head } : null);
        },
        () => {},
      );
    return () => {
      alive = false;
    };
  }, [current]);
  return her;
}

/** The HUD pieces the stylesheet lays as backgrounds, each as `--<game name>`. */
const BACKDROPS = [
  'deco_card_game_hud_232', 'deco_card_game_hud_229', 'deco_card_game_hud_230', 'deco_card_game_hud_235', 'deco_card_game_hud_234',
  'deco_card_game_hud_39', 'deco_card_game_hud_04', 'icon_info_04', 'icon_info_04_1', 'icon_info_04_2',
];
const backdrops = () => Object.fromEntries(BACKDROPS.map((n) => [`--${n}`, `url("${hud(n)}")`])) as CSSProperties;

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
 *  shows its summary; between rounds the shop covers the table until the user is done, and a choice agentd waits for opens
 *  over everything. The user's relics report at the top left as they fire. A seat's plate opens its details. Only the keys
 *  and plates take the pointer. */
export function CardsRoot() {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const { game, read, failure, busy, press, shop, retry, leave } = useTable();
  const [seat, setSeat] = useState<CardsSeat | null>(null);
  useEffect(() => getBridge().cards.onSeat(setSeat), []);
  const page = usePage();
  const faces = useCardArt();
  const found = useHer();
  const her = { name: found?.name ?? t('side.character'), head: found?.head };
  const name = her.name;
  const left = useCountdown(game);
  const shopLeft = useCountdown(game, 'shop_left_s');
  const [info, setInfo] = useState<Who | null>(null);
  const v = tableView(game);
  useRegions(ref);
  const user = v.sides?.user;
  const herSide = v.sides?.character;
  const shopping = game != null && v.phase === 'shop' && user != null && !user.ready && game.shop != null;
  const infoSide = info && v.sides?.[info];
  const clock = v.phase === 'turn' || v.phase === 'shop' ? (v.phase === 'shop' ? shopLeft : left) : null;
  const stand = v.keys.find((k) => k.key === 'stand');
  const main = v.keys.find((k) => k.key !== 'stand');
  const keyOf = (k: { key: Key; enabled: boolean }) => (
    <TableKey
      key={k.key}
      tone={k.key === 'stand' ? 'stand' : 'go'}
      icons={k.key === 'stand' ? ['deco_card_game_hud_14'] : k.key === 'hit' ? ['deco_card_game_hud_02_1', 'deco_card_game_hud_02_2'] : []}
      name={k.key}
      disabled={!read || !k.enabled || (busy != null && busy !== k.key)}
      reason={busy != null || !read ? t('reason.busy') : t('reason.notNow')}
      loading={busy === k.key}
      onPress={() => press(k.key)}
    >
      {t(`key.${k.key}`)}
    </TableKey>
  );
  return (
    <div ref={ref} className={styles.root} style={backdrops()} data-surface-root="cards" data-theme="dark" data-phase={v.phase} data-status={v.status}>
      {!shopping && (
        <section className={styles.hud} aria-label={t('aria.table')} style={tableStyle(seat, page)}>
          {read || !failure ? (
            // The main key first: it leads the tab order, as it did beside 停牌.
            [main, stand].map((k) => k && keyOf(k))
          ) : (
            <TableKey tone="go" icons={[]} name="retry" onPress={retry}>
              {t('common:actions.retry')}
            </TableKey>
          )}
          <div className={styles.title}>
            {v.leave && (
              <TableKey tone="leave" icons={['deco_mainhud_exit_icon']} name="leave" disabled={busy != null} reason={t('reason.busy')} loading={busy === 'leave'} onPress={leave}>
                {t('key.leave')}
              </TableKey>
            )}
            <Status v={v} failure={failure} />
          </div>
          {user?.gold != null && <Gold gold={user.gold} delta={user.goldDelta} />}
          {user && (
            <div className={styles.mine} role="group" aria-label={t('aria.side', { name: t('side.user'), points: user.points })} data-who="user">
              <Points side={user} />
              <Fan side={user} round={v.round} faces={faces} />
              {user.marks[0] && <Bubble state={user.marks[0]} />}
              {clock != null && <Countdown left={clock} />}
              <span className={styles.row}>
                <Dealer side={user} />
                <span className={styles.emblem}>
                  <button type="button" data-region aria-label={t('aria.plate', { name: t('side.user') })} onClick={() => setInfo('user')}>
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
                <button type="button" data-region aria-label={t('aria.plate', { name })} onClick={() => setInfo('character')}>
                  <span className={styles.bar} aria-hidden="true" />
                  <span className={styles.plateName}>{name}</span>
                  {her.head && <img className={styles.head} src={her.head} alt="" draggable={false} />}
                </button>
              </span>
              {v.phase === 'shop' ? <Bubble state={herSide.ready ? 'ready' : 'wait'} /> : herSide.marks[0] && <Bubble state={herSide.marks[0]} />}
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
      {v.phase === 'round' && <Settle view={v} faces={faces} her={her} shopNext={game?.shop_s != null} />}
      {shopping && (
        <ShopPanel game={game} view={v} faces={faces} her={her} left={shopLeft} busy={busy} onShop={shop} onLeave={leave} onInfo={setInfo} />
      )}
      {shopping && failure && (
        <p className={styles.shopFailure} role="status" data-tone="warn">
          {failure}
        </p>
      )}
      <EffectReport game={game} art={faces?.shop ?? null} />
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
        <InfoPanel side={infoSide} name={info === 'user' ? t('side.user') : name} head={info === 'character' ? her.head : undefined} maxHp={v.maxHp} faces={faces} onClose={() => setInfo(null)} />
      )}
    </div>
  );
}

/** One of the table's keys: 停牌 the game's blue bar at the table's lower left, the others its yellow bar at the lower right,
 *  leave the white plate over its top left; each with the game's icons. A key that cannot be pressed says why. */
function TableKey({ tone, icons, name, disabled, reason, loading, onPress, children }: {
  tone: 'stand' | 'go' | 'leave';
  icons: string[];
  name: string;
  disabled?: boolean;
  reason?: string;
  loading?: boolean;
  onPress: () => void;
  children: string;
}) {
  const reasonId = useId();
  const glyphs = icons.length > 0 && (
    <span className={styles.keyIcon} aria-hidden="true">
      {icons.map((i) => (
        <img key={i} src={hud(i)} alt="" draggable={false} />
      ))}
    </span>
  );
  return (
    <span className={styles.key} data-tone={tone}>
      <button
        type="button"
        data-key={name}
        data-region
        aria-disabled={disabled || undefined}
        aria-busy={loading || undefined}
        aria-describedby={disabled && reason ? reasonId : undefined}
        title={disabled ? reason : undefined}
        onClick={() => {
          if (!disabled && !loading) onPress();
        }}
      >
        {tone !== 'stand' && glyphs}
        <span className={styles.keyLabel}>{children}</span>
        {tone === 'stand' && glyphs}
      </button>
      {disabled && reason && (
        <span id={reasonId} hidden>
          {reason}
        </span>
      )}
    </span>
  );
}

/** The band's title: the round and, while it plays, what losing it costs; under them what happened. A failure in their place. */
function Status({ v, failure }: { v: TableView; failure: string | null }) {
  const { t } = useTranslation('play');
  if (failure)
    return (
      <p className={styles.status} role="status" data-tone="warn">
        <span className={styles.says}>{failure}</span>
      </p>
    );
  const settled = v.phase === 'round' || v.phase === 'over';
  const says = v.phase !== 'turn' ? t(`status.${v.status}`, { n: v.loss }) : null;
  return (
    <div className={styles.status} role="status" data-settled={settled || undefined} data-status={v.status}>
      {v.phase !== 'none' && <span className={styles.round}>{t('round', { round: v.round })}</span>}
      {(v.phase === 'turn' || v.phase === 'wait') && (
        <span className={styles.stake} data-depth="">
          <span className={styles.warn}>
            <img src={hud('deco_card_game_hud_type_2')} alt="" draggable={false} />
          </span>
          <span>{t('stake', { n: v.stake })}</span>
          <img className={styles.stakeCarrot} src={hud('icon_info_04')} alt="" draggable={false} />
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

/** What a side's hand came to, or in the shop whether she is done choosing, as the game's state bubble over the cards. */
const BUBBLE: Readonly<Record<Mark | 'ready' | 'wait', string>> = {
  bust: 'deco_card_game_hud_254',
  stood: 'deco_card_game_hud_255',
  twentyOne: 'deco_card_game_hud_257',
  ready: 'deco_card_game_hud_251',
  wait: 'deco_card_game_hud_252',
};

function Bubble({ state }: { state: Mark | 'ready' | 'wait' }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.bubble} data-state={state}>
      <img src={hud(BUBBLE[state])} alt="" draggable={false} />
      {state === 'ready' || state === 'wait' ? t(`shop.${state}`) : t(`mark.${state}`)}
    </span>
  );
}

/** A side's points on the game's score plate, filling towards this round's cap, the extra points the settle adds at its corner
 *  and the cap under it. */
function Points({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  const fill = Math.max(0, Math.min(1, side.cap > 0 ? side.points / side.cap : 0));
  const state = side.points > side.cap ? 'over' : side.points === side.cap ? 'full' : undefined;
  return (
    <span className={styles.score}>
      <span className={styles.scoreBox} data-state={state} style={{ '--fill': `${fill * 100}%` } as CSSProperties}>
        <span className={styles.scoreFill} />
        <b className={styles.points} aria-hidden="true">
          {side.points}
        </b>
        {side.extra > 0 && <span className={styles.extra}>+{side.extra}</span>}
      </span>
      <span className={styles.cap}>{t('cap', { n: side.cap })}</span>
    </span>
  );
}

/** The user's gold in the game's wallet bar, with what the last step changed; only theirs moves, as in the game. */
function Gold({ gold, delta }: { gold: number; delta: number }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.gold} aria-label={t('shop.goldHave', { n: gold })}>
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
 *  The game's cards once the app's game art reads (an enhanced card in its enhance's look), its own drawn cards until then. */
function Fan({ side, round, faces }: { side: SideView; round: number; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const n = side.cards.length;
  const first = n - side.fresh;
  // Spread narrows as the hand grows, so six cards stay as wide as four would.
  const step = n > 1 ? Math.min(9, 34 / (n - 1)) : 0;
  return (
    <ol className={styles.fan} aria-label={t('aria.handUser')} style={{ '--count': n } as CSSProperties}>
      {side.cards.map((c, i) => (
        <li
          key={`${round}-${i}`}
          className={styles.slot}
          data-fresh={i >= first || undefined}
          style={{ '--a': `${(i - (n - 1) / 2) * step}deg`, '--n': i - first } as CSSProperties}
        >
          <span className={styles.flip}>
            <span className={styles.front}>
              {faces ? (
                <GameCardFace card={c} faces={faces} label={t('aria.card', { suit: t(`suit.${c.suit}`), rank: rankText(c.rank) })} />
              ) : (
                <CardFace card={c} label={t('aria.card', { suit: t(`suit.${c.suit}`), rank: rankText(c.rank) })} />
              )}
            </span>
            <span className={styles.rear} aria-hidden="true">
              {faces ? <GameCardBack faces={faces} enh={c.enh} /> : <CardBack />}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}
