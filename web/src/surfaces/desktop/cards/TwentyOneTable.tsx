// The table of twenty-one while a round is played: the game's own HUD, laid out for a camera that looks across the table. The
// others' plates stand in one row over their heads, the user's points, cards and HP between the two keys.
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { GameCardBack, GameCardFace } from '../GameCard';
import type { WireGame, Who } from './api';
import { cardLabel, Carrots, Coin, cardTip, rankText, SuitFigure } from './art';
import { Avatar } from './Avatar';
import { hud } from './gameUi';
import type { Key, KeyView, Mark, SideView, TableView } from './model';
import type { Tab } from './InfoPanel';
import { Bar, Group, Key as GameButton, Leave, Part, px, Tints, Words } from './parts';
import { Banner, Spin } from './Stage';
import type { Seat } from './Settle';
import h from '../CardsRoot.module.css';
import s from './TwentyOneTable.module.css';

export function TwentyOneTable({ view: v, game, seats, faces, missing, busy, deciding, read, failure, retry, onKey, onLeave, onInfo, onHelp }: {
  view: TableView; game: WireGame | null; seats: Record<Who, Seat>; faces: CardFaces | null; missing: boolean;
  busy: string | null; read: boolean; failure: string | null;
  /** Every choice of the step is made and its cards are about to move. */
  deciding: boolean;
  /** Set while the table on screen is out of date: null when a retry cannot help. */
  retry: (() => void) | null | undefined;
  onKey: (key: Key) => void; onLeave: () => void; onInfo: (who: Who, tab?: Tab) => void; onHelp: () => void;
}) {
  const { t } = useTranslation(['play', 'common']);
  const user = v.sides?.user;
  const waits = busy != null || !read ? t('reason.busy') : null;
  const off = (k: KeyView) => waits ?? (k.enabled ? null : t('reason.notNow'));
  const main = v.main, stale = retry !== undefined;
  const opening = game?.reveal_left_s != null;
  const round = !!game && game.round > 1 && game.events.some((e) => e.type === 'round_start');
  const banner = !game || v.phase === 'none' || opening ? null
    : deciding ? t('banner.decided')
    : v.phase === 'round' ? t('banner.settle')
    : v.phase !== 'turn' && v.phase !== 'wait' ? null
    : game.events.some((e) => e.type === 'round_start') ? t('banner.deal')
    : game.events.some((e) => e.type === 'draw' || e.type === 'stand') ? t('turn', { n: game.turn }) : null;
  const step = `${game?.round}-${game?.turn}`;
  const deckCount = (who: Who) => !opening && v.sides?.[who] && <DeckCount key={who} who={who} n={v.sides[who].deck_uids.length} name={seats[who].name} onOpen={() => onInfo(who, 'deck')} />;
  return <>
    <Tints />
    {/* The main key first: it leads the tab order. */}
    {retry ? <Bar key="retry" side="right" label={t('common:actions.retry')} off={busy === 'retry' ? t('reason.busy') : null} onPress={retry} />
      : main && !stale ? <Bar key={main.key} side="right" label={t(`key.${main.key}`)} off={off(main)} onPress={() => onKey(main.key)}
        icon={main.key === 'hit' ? <DrawLoop /> : <Part art="100" box={[0, 0, 144, 88]} tint="black" />}>
        {main.key === 'hit' && user && <PickTip side={user} />}
      </Bar> : <Bar side="right" />}
    <Bar side="left" tint="blue" label={v.stand && !stale ? t('key.stand') : undefined} off={v.stand && off(v.stand)}
      onPress={() => onKey('stand')} icon={<Part art="14" box={[0, 0, 112, 82]} />} />

    {v.leave && <Leave off={busy != null ? t('reason.busy') : null} onPress={onLeave} />}
    <Group at={[v.leave ? -708 : -937, 662]}><Status v={v} turn={game?.turn ?? 0} failure={v.pending ? null : failure} missing={missing} /></Group>
    {user && <Gold gold={user.gold} delta={user.goldDelta} />}
    <Group at={[902, 662]}><GameButton box={[0, 0, 70, 70]} label={t('help.title')} onPress={onHelp}>
      <Part art="btn_common_settlement_icon_new" box={[0, 0, 56, 56]} />
    </GameButton></Group>
    {banner && <Banner key={`${step}-${banner}`} tone={round && v.phase === 'turn' && !deciding ? 'round' : undefined} title={round && v.phase === 'turn' && !deciding ? t('banner.round', { n: game!.round }) : banner} sub={round && v.phase === 'turn' && !deciding ? banner : undefined} />}
    {opening && <Spin firstLabel={t('dealer')} seats={([['user', 'below'], ['guest1', 'left'], ['character', 'above'], ['guest2', 'right']] as const).filter(([who]) => v.sides?.[who])
      .map(([who, side]) => ({ ...seats[who], key: who, first: game.dealer === who, side }))} />}
    {(['guest1', 'character', 'guest2'] as const).map(deckCount)}

    {([['guest1', -530], ['character', 0], ['guest2', 530]] as const).map(([who, x]) => {
      const side = v.sides?.[who];
      return side && <Rival key={who} x={x} side={side} view={v} step={step} deciding={deciding} seat={seats[who]} first={game?.dealer === who} onInfo={() => onInfo(who, 'hand')} />;
    })}

    {user && <Group at={[0, 0]} bottom who="user" label={t('aria.side', { name: t('side.user'), points: user.points })}>
      <span className={s.score} style={{ left: px(-292) }}><Points side={user} /></span>
      <span className={s.life}>
        <span className={s.emblem}>
          <button type="button" data-region aria-label={t('aria.plate', { name: t('side.user') })} onClick={() => onInfo('user')}>
            <img src={hud('deco_card_game_hud_228')} alt="" draggable={false} />
          </button>
        </span>
        {!!user.hp && <Hp side={user} view={v} />}
      </span>
      {game?.dealer === 'user' && <span className={s.first}><Dealer /></span>}
    </Group>}
    {/* The opening shows the user their whole deck in the fan. */}
    {user && <Fan side={opening ? { ...user, hand: user.deck, fresh: user.deck.length } : user} round={v.round} faces={faces} missing={missing} />}
    {/* Over the fan, whose last card reaches it. */}
    {deckCount('user')}
    {user && !out(user) && <StateBubble key={`${step}-${deciding}`} side={user} deciding={deciding} mine />}
    {missing && <p className={h.artMissing}>{t('artMissing')}</p>}
  </>;
}

/** Another player's plate over their head: who it is, their HP and points; it opens their details. */
function Rival({ x, side, view, step, deciding, seat, first, onInfo }: {
  x: number; side: SideView; view: TableView; step: string; deciding: boolean; seat: Seat; first: boolean; onInfo: () => void;
}) {
  const { t } = useTranslation('play');
  const gone = out(side);
  const choosing = (view.phase === 'turn' || view.phase === 'wait') && !side.mark && !gone;
  return <Group at={[x, 553]} who={side.who} label={t('aria.side', { name: seat.name, points: side.points })}>
    <button type="button" className={s.rival} data-region data-out={gone || undefined} title={seat.name} aria-label={t('aria.plate', { name: seat.name })} onClick={onInfo}>
      <span className={s.centre}>
        <Part art="bg_common_r8_shadown_p2" box={[0, -9, 514, 128]} tint="plate" alpha={0.88} />
        {choosing && <Part box={[0, -50, 486, 4]} tint="yellow" />}
      </span>
      <Avatar src={seat.head} className={s.head} />
      <span className={s.who}><b>{seat.name}</b><img src={hud('deco_card_game_hud_30')} alt="" draggable={false} />{first && <Dealer />}</span>
      {gone ? <b className={s.out}><img src={hud('deco_card_game_hud_28')} alt="" draggable={false} />{t('settle.out')}</b> : <span className={s.hearts}><Hp side={side} view={view} /></span>}
      {!gone && <span className={s.tally}><Points side={side} /></span>}
    </button>
    {!gone && (view.phase === 'shop' ? <span className={s.mark}><Bubble state={side.ready ? 'ready' : 'wait'} cap={side.cap} /></span>
      : <StateBubble key={`${step}-${deciding}`} side={side} deciding={deciding} />)}
  </Group>;
}

/** Out of the game, with nothing more to lose. */
const out = (side: SideView) => !side.hp && !side.lost;

/** Over a side's cards: its choice as made, then what it came to; a draw's goes again after a moment. */
function StateBubble({ side, deciding, mine }: { side: SideView; deciding: boolean; mine?: boolean }) {
  const state = deciding && !side.mark ? 'decided' : side.mark ?? (side.drew ? 'draw' : null);
  return state && <span className={s.mark} data-mine={mine || undefined} data-passing={state === 'draw' || undefined}><Bubble state={state} cap={side.cap} /></span>;
}

/** The cards left on a side's deck, on the deck; pressed, that side's deck. */
function DeckCount({ who, n, name, onOpen }: { who: Who; n: number; name: string; onOpen: () => void }) {
  const { t } = useTranslation('play');
  return <button type="button" className={s.deckCount} data-who={who} data-region aria-label={t('info.deckOf', { name, n })} onClick={onOpen}>{n}</button>;
}

/** Over 抽牌: the chance the next card busts, relics not counted, or why there is none to draw. */
function PickTip({ side: { pick_tip: tip, bust_pct: pct } }: { side: SideView }) {
  const { t } = useTranslation('play');
  if (tip !== 'bust') return <span className={s.tip} data-tip={tip}>
    <Part art="294" box={[180, 112, 360, 108]} tint="plate" /><Words box={[180, 117, 320, 60]} size={28}>{t(tip === 'full' ? 'tip.full' : 'tip.noCards')}</Words></span>;
  const level = pct < 30 ? 'low' : pct < 60 ? 'mid' : 'high';
  return <span className={s.tip} data-tip="bust" data-level={level}>
    <Part art="294" box={[180, 112, 360, 108]} tint={({ low: 'teal', mid: 'yellow', high: 'pink' } as const)[level]} />
    <Part art="295" box={[46, 118, 58, 58]} tint={level === 'high' ? undefined : 'black'} />
    <Words box={[164, 134, 160, 34]} size={26} end="left">{t('tip.bust')}</Words>
    <Words box={[164, 107, 160, 26]} size={20} end="left">{t('tip.blessing')}</Words>
    <span className={s.pct}>{t('tip.pct', { n: pct })}</span>
  </span>;
}

/** The band's title: the round, what losing it costs while it plays, and what happened. A failure in their place. */
function Status({ v, turn, failure, missing }: { v: TableView; turn: number; failure: string | null; missing: boolean }) {
  const { t } = useTranslation('play');
  const playing = v.phase === 'turn' || v.phase === 'wait';
  const says = failure ?? (v.sides?.guest1
    ? v.phase === 'wait' ? t(v.sides.user.hp ? 'group.wait' : 'group.watch') : null
    : v.phase !== 'turn' && !v.pending ? t(`status.${v.status}`, { n: v.loss }) : null);
  return <div className={s.status} role="status" data-status={v.status} data-tone={failure ? 'warn' : undefined}>
    {!failure && v.phase !== 'none' && <span className={s.round}><b>{t('round', { round: v.round })}</b>{playing && <span>{t('turn', { n: turn })}</span>}</span>}
    {!failure && playing && <span className={s.stake}>
      {!missing && <span className={s.warn} aria-hidden="true"><img src={hud('deco_card_game_hud_type_2')} alt="" draggable={false} /></span>}
      <span>{t('stake')}</span>
      {!missing && <img className={s.carrot} src={hud('icon_info_04')} alt="" draggable={false} />}
      <b>{t('stakeN', { n: v.stake })}</b>
    </span>}
    {says && <span className={s.says}>{says}</span>}
  </div>;
}

/** A side's HP as the game's carrots: kept, at stake this round, just lost, gone. */
function Hp({ side, view }: { side: SideView; view: TableView }) {
  const { t } = useTranslation('play');
  const keep = side.hp - side.atStake;
  const cell = (i: number) => (i < keep ? 'on' : i < side.hp ? 'stake' : i < side.hp + side.lost ? 'lost' : 'off');
  return <span className={s.hp} role="meter" aria-valuemin={0} aria-valuemax={view.maxHp} aria-valuenow={side.hp} aria-label={t('aria.hp', { hp: side.hp, max: view.maxHp })}>
    <Carrots max={view.maxHp} cell={cell} />
  </span>;
}

/** 先手: by the side that reveals first this round. */
function Dealer() {
  const { t } = useTranslation('play');
  return <span className={s.flag} role="img" aria-label={t('dealer')}>
    <img src={hud('deco_card_game_hud_222')} alt="" draggable={false} /><img src={hud('deco_card_game_hud_29')} alt="" draggable={false} />
  </span>;
}

/** What a side's hand came to, or in the shop whether they are done choosing, as the game's state bubble. */
const BUBBLE: Readonly<Record<Mark | 'ready' | 'wait' | 'decided' | 'draw', string>> = {
  bust: 'deco_card_game_hud_254', stood: 'deco_card_game_hud_255', twentyOne: 'deco_card_game_hud_257', ready: 'deco_card_game_hud_251', wait: 'deco_card_game_hud_252',
  decided: 'deco_card_game_hud_251', draw: 'deco_card_game_hud_02_2',
};

function Bubble({ state, cap }: { state: keyof typeof BUBBLE; cap: number }) {
  const { t } = useTranslation('play');
  return <span className={s.bubble} data-state={state}>
    <span className={s.bubbleShadow} aria-hidden="true" /><span className={s.bubblePlate} aria-hidden="true" /><span className={s.bubbleRim} aria-hidden="true" />
    <img src={hud(BUBBLE[state])} alt="" draggable={false} />
    <span className={s.bubbleText}>{state === 'ready' || state === 'wait' ? t(`shop.${state}`) : t(`mark.${state}`, { n: cap })}</span>
  </span>;
}

/** A side's points on the game's score plate, the fill rising towards this round's cap. */
function Points({ side }: { side: SideView }) {
  const { t } = useTranslation('play');
  const state = side.mark === 'bust' ? 'bust' : side.points === side.cap ? 'full' : 'normal';
  return <span className={s.points} data-point={state}>
    <span className={s.box} style={{ '--score-fill': `${Math.min(1, side.points / side.cap) * 100}%` } as CSSProperties}>
      <span key={state} className={s.fill} />
      {state === 'full' && <span className={s.burst} aria-hidden="true" />}
      <b aria-hidden="true">{side.points}</b>
      {side.extra > 0 && <span className={s.extra}>+{side.extra}</span>}
      {side.gain > 0 && <span key={side.points} className={s.gain}>+{side.gain}</span>}
    </span>
    <span className={s.cap}>{t('cap', { n: side.cap })}</span>
  </span>;
}

/** The user's gold in the game's wallet bar, with what the last step changed; only theirs moves, as in the game. */
function Gold({ gold, delta }: { gold: number; delta: number }) {
  const { t } = useTranslation('play');
  return <Group at={[850, 662]}><span className={s.gold} role="img" aria-label={t('shop.goldHave', { n: gold })}>
    <Coin />
    {delta !== 0 && <span className={s.delta} data-down={delta < 0 || undefined} aria-hidden="true">{delta > 0 ? `+${delta}` : delta}</span>}
    <b aria-hidden="true">{gold}</b>
  </span></Group>;
}

/** The user's cards held as a fan about a point under the screen's edge; a dealt card comes down from the table and turns over.
 *  Nothing in the slots until the art reads, and each card's name in words when the app has no card art. */
function Fan({ side, round, faces, missing }: { side: SideView; round: number; faces: CardFaces | null; missing: boolean }) {
  const { t } = useTranslation('play');
  const n = side.hand.length;
  const first = n - side.fresh;
  // Spread narrows as the hand grows, so six cards stay as wide as four would.
  const step = n > 1 ? Math.min(9, 34 / (n - 1)) : 0;
  return <ol className={s.fan} aria-label={t('aria.handUser')}>
    {side.hand.map((c, i) => {
      const label = cardLabel(c, faces);
      return <li key={`${round}-${i}-${c.suit}${c.rank}${c.enh ?? ''}`} className={h.slot} data-fresh={(faces && i >= first) || undefined} data-region
        style={{ '--a': `${(i - (n - 1) / 2) * step}deg`, '--n': i - first } as CSSProperties}>
        {faces ? <span className={h.flip}>
          <span className={h.front}><GameCardFace card={c} faces={faces} label={label} /></span>
          <span className={h.rear} aria-hidden="true"><GameCardBack faces={faces} enh={c.enh} /></span>
        </span> : missing && <span className={h.named}>{label}</span>}
        <span className={s.cardTip} role="tooltip">
            <b><SuitFigure suit={c.suit} />{rankText(c.rank)}</b>
            {cardTip(c, faces).split(' · ').slice(1).map((line) => <span key={line}>{line}</span>)}
        </span>
      </li>;
    })}
  </ol>;
}

/** 抽牌's icon, the game's loop: the figure, the card on its yellow square and the three edges of the cards under it. */
function DrawLoop() {
  return <span className={s.loop} aria-hidden="true">
    <img className={s.figure} src={hud('deco_card_game_hud_02_1')} alt="" draggable={false} />
    <span className={s.edges}><i /><i /><i /></span>
    <span className={s.drawn}><img src={hud('deco_card_game_hud_02_2')} alt="" draggable={false} /></span>
  </span>;
}
