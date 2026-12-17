import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type CardFaces, type CardsSeat } from '../../bridge';
import { AgentdCallError } from '../../bridge/agentd';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { failureText } from '../../domain/errorText';
import { actOn, leaveGame, readTable, shopOn, startGame, type ShopAction, type WireGame, type WireTable, type Who } from '../../pages/play/api';
import { CardBack, CardFace, rankText } from '../../pages/play/Card';
import { useCountdown, useTableChanges } from '../../pages/play/live';
import { ACTION_OF, tableView, type Key, type SideView, type TableView } from '../../pages/play/model';
import { stepFailure } from '../../pages/play/usePlayTable';
import { Btn } from '../../ui';
import { Coin } from './cards/art';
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

/** `stack.html#/cards`: 和角色打牌 at the bottom of her screen while the renderer draws her and her half of the table. The user's
 *  hand is held as a fan at the lower left with their HP, points and gold over it and what happened above, with the seconds
 *  left of their choice; her HP stands over her head and her points under her cards once native says where she sits
 *  (`cards.onSeat`), in a plate by the keys until then. The side that reveals first this round carries 先手. The keys stand
 *  at the lower right. A settled round shows its summary; between rounds the shop covers the table until the user is done,
 *  and a choice agentd waits for opens over everything. The user's relics report at the top left as they fire. A seat's name
 *  plate opens its details. Only the keys, plates, panels and pop-ups take the pointer. */
export function CardsRoot() {
  const { t } = useTranslation(['play', 'common']);
  const ref = useRef<HTMLDivElement>(null);
  const { game, read, failure, busy, press, shop, retry, leave } = useTable();
  const [seat, setSeat] = useState<CardsSeat | null>(null);
  useEffect(() => getBridge().cards.onSeat(setSeat), []);
  const [faces, setFaces] = useState<CardFaces | null>(null);
  useEffect(() => getBridge().cards.onFaces(setFaces), []);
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
  const herLabel = herSide && t('aria.side', { name, points: herSide.points });
  const shopping = game != null && v.phase === 'shop' && user != null && !user.ready && game.shop != null;
  const infoSide = info && v.sides?.[info];
  return (
    <div ref={ref} className={styles.root} data-surface-root="cards" data-theme="dark" data-phase={v.phase} data-status={v.status}>
      {!shopping && (
        <div className={styles.left}>
          <Status v={v} failure={failure} left={v.phase === 'shop' ? shopLeft : left} />
          {user && (
            <section className={styles.mine} aria-label={t('aria.side', { name: t('side.user'), points: user.points })}>
              <div className={styles.stats} data-who="user">
                <Plate name={t('side.user')} onOpen={() => setInfo('user')} />
                <Dealer side={user} />
                <Hp side={user} view={v} />
                <Points side={user} />
                <Gold side={user} />
              </div>
              <Fan side={user} round={v.round} faces={faces} />
            </section>
          )}
        </div>
      )}
      {!shopping && herSide && seat && (
        <div className={styles.seated} aria-label={herLabel} role="group" data-who="character">
          <div className={styles.overHead} style={{ '--x': `${seat.head.x + seat.head.width / 2}px`, '--y': `${seat.head.y}px` } as CSSProperties}>
            <Plate name={name} onOpen={() => setInfo('character')} />
            <Hp side={herSide} view={v} />
            {v.phase === 'shop' ? <Ready side={herSide} /> : <Dealer side={herSide} />}
          </div>
          <div className={styles.underHand} style={{ '--x': `${seat.hand.x + seat.hand.width / 2}px`, '--y': `${seat.hand.y + seat.hand.height}px` } as CSSProperties}>
            <Points side={herSide} />
          </div>
        </div>
      )}
      {!shopping && (
        <section className={styles.dock} aria-label={t('aria.table')}>
          {herSide && !seat && (
            <div className={styles.hers} aria-label={herLabel} role="group">
              <Plate name={name} onOpen={() => setInfo('character')} />
              {v.phase === 'shop' ? <Ready side={herSide} /> : <Dealer side={herSide} />}
              <div className={styles.stats} data-who="character">
                <Hp side={herSide} view={v} />
                <Points side={herSide} />
              </div>
            </div>
          )}
          {read || !failure ? (
            <div className={styles.keys}>
              {v.keys.map((k, i) => (
                <span key={k.key} data-region>
                  <Btn
                    variant={i === 0 ? 'primary' : 'ghost'}
                    size="sm"
                    disabled={!read || !k.enabled || (busy != null && busy !== k.key)}
                    disabledReason={busy != null || !read ? t('reason.busy') : t('reason.notNow')}
                    loading={busy === k.key}
                    onClick={() => press(k.key)}
                  >
                    {t(`key.${k.key}`)}
                  </Btn>
                </span>
              ))}
            </div>
          ) : (
            <div className={styles.keys}>
              <span data-region>
                <Btn variant="ghost" size="sm" onClick={retry}>
                  {t('common:actions.retry')}
                </Btn>
              </span>
            </div>
          )}
          {v.leave && (
            <span className={styles.leave} data-region>
              <Btn variant="text" size="sm" disabled={busy != null} disabledReason={t('reason.busy')} loading={busy === 'leave'} onClick={leave}>
                {t('key.leave')}
              </Btn>
            </span>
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

/** What the user reads over their hand: the round and its stake while a round plays and the seconds left while they pick
 *  (of the shop while they wait for her there), else what happened; a failure over both. */
function Status({ v, failure, left }: { v: TableView; failure: string | null; left: number | null }) {
  const { t } = useTranslation('play');
  if (failure)
    return (
      <p className={styles.status} role="status" data-tone="warn">
        {failure}
      </p>
    );
  const settled = v.phase === 'round' || v.phase === 'over';
  return (
    <div className={styles.status} role="status" data-settled={settled || undefined} data-status={v.status}>
      {v.phase !== 'none' && (
        <span className={styles.round}>
          <span>{t('round', { round: v.round })}</span>
          {(v.phase === 'turn' || v.phase === 'wait') && <span className={styles.stake}>{t('stake', { n: v.stake })}</span>}
          {(v.phase === 'turn' || v.phase === 'shop') && left != null && <Countdown left={left} />}
        </span>
      )}
      {v.phase !== 'turn' && <span className={styles.says}>{t(`status.${v.status}`, { n: v.loss })}</span>}
    </div>
  );
}

/** A seat's name; pressing it opens the seat's details. */
function Plate({ name, onOpen }: { name: string; onOpen: () => void }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.name} data-region>
      <button type="button" aria-label={t('aria.plate', { name })} onClick={onOpen}>
        {name}
      </button>
    </span>
  );
}

/** A side's HP cells: kept, at stake this round, just lost, gone. */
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

/** The seconds left of the user's choice (at 0 agentd stands for them), or of the shop. */
function Countdown({ left }: { left: number }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.clock} data-warn={left < 5 || undefined} role="timer">
      {t('countdown', { n: left })}
    </span>
  );
}

/** 先手 by the side that reveals first this round. */
function Dealer({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  return side.dealer ? <span className={styles.dealer}>{t('dealer')}</span> : null;
}

/** In the shop: whether she is done choosing. */
function Ready({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.dealer} data-ready={side.ready || undefined}>
      {t(side.ready ? 'shop.ready' : 'shop.wait')}
    </span>
  );
}

/** A side's points, the extra points the settle adds and this round's cap, with what its hand came to. */
function Points({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  return (
    <span className={styles.tally}>
      <span className={styles.points} data-over={side.points > side.cap || undefined} aria-hidden="true">
        {side.points}
        {side.extra > 0 && <sup className={styles.extra}>+{side.extra}</sup>}
      </span>
      <span className={styles.cap}>{t('cap', { n: side.cap })}</span>
      {side.marks.length > 0 && (
        <span className={styles.marks}>
          {side.marks.map((m) => (
            <span key={m} className={styles.mark} data-mark={m}>
              {t(`mark.${m}`)}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/** The user's gold, with what the last step changed; only theirs moves, as in the game. */
function Gold({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  if (side.gold == null) return null;
  return (
    <span className={styles.gold} aria-label={t('shop.goldHave', { n: side.gold })}>
      <Coin />
      <b>{side.gold}</b>
      {side.goldDelta !== 0 && (
        <span className={styles.goldDelta} data-down={side.goldDelta < 0 || undefined} aria-hidden="true">
          {side.goldDelta > 0 ? `+${side.goldDelta}` : side.goldDelta}
        </span>
      )}
    </span>
  );
}

/** The user's cards held as a fan about a point under the screen's edge; a dealt card comes down from the table and turns over.
 *  The game's cards once the room gives them (an enhanced card in its enhance's look), its own drawn cards until then. */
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
