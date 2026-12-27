// A round of Dou Dizhu in the game's own HUD. Every `box` is [x, y, width, height] of the prefab: from the group's middle, y up.
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import { GameCardBack } from '../GameCard';
import { playLandlord, type CardRoom, type WireTable } from './api';
import { JokerCard, TableCard } from './art';
import { Avatar } from './Avatar';
import { hud, SUITS } from './gameUi';
import h from '../CardsRoot.module.css';
import s from './LandlordTable.module.css';

export type Match = Extract<CardRoom, { mode: 'landlord' }>;
type Box = readonly [x: number, y: number, width: number, height: number];
type Slice = readonly [top: number, right: number, bottom: number, left: number];

const px = (n: number) => `calc(${n} * var(--t))`;
const place = ([x, y, w, height]: Box): CSSProperties => ({ left: px(x - w / 2), top: px(-y - height / 2), width: px(w), height: px(height) });

/** The game multiplies its white sprites by a colour, their black shadows stay. */
const TINTS = { yellow: '#FFF100', green: '#98DE65', dark: '#2F2F2F', plate: '#222222', black: '#000000', soft: '#94D861',
  tab: '#FFEB55', leaf: '#06841E', grey: '#444444' } as const;
type Tint = keyof typeof TINTS;
const Tints = () => (
  <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
    {Object.entries(TINTS).map(([name, hex]) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      return (
        <filter key={name} id={`ddz-${name}`} colorInterpolationFilters="sRGB">
          <feColorMatrix values={`${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 1 0`} />
        </filter>
      );
    })}
  </svg>
);

const SLICE: Readonly<Record<string, Slice>> = {
  deco_card_game_hud_05: [0, 45, 0, 52], deco_card_game_hud_12: [0, 47, 0, 52], deco_card_game_hud_108: [0, 12, 0, 86],
  deco_card_game_hud_292: [26, 35, 30, 35], bg_common_r8_shadown_p2: [21, 29, 37, 28], bg_common_r10_shadown_p2: [18, 25, 32, 25],
  bg_common_shadow_r0_p2_02: [15, 15, 15, 15], deco_card_game_hud_137: [0, 99, 0, 19], deco_card_game_hud_185: [0, 400, 0, 33],
  bg_collection_tag_r16: [0, 21, 0, 21], bg_common_r8_2: [20, 20, 20, 20],
};

/** A sprite of the prefab; `art` a number: of the card game's own HUD. Without `art` a plain rectangle. */
export function Part({ art, box, tint, alpha, tile, flip, turn }: {
  art?: string; box: Box; tint?: Tint; alpha?: number; tile?: readonly [number, number]; flip?: boolean; turn?: number;
}) {
  const name = art && /^\d/.test(art) ? `deco_card_game_hud_${art}` : art;
  const slice = name && SLICE[name], url = name && `url("${hud(name)}")`;
  return <i className={s.part} aria-hidden="true" style={{ ...place(box),
    ...(!url ? { background: tint && TINTS[tint] } : slice
      ? { borderStyle: 'solid', borderWidth: 0, borderImage: `${url} ${slice.join(' ')} fill / ${slice.map(px).join(' ')} stretch` }
      : { background: `${url} 0 0 / ${tile ? tile.map(px).join(' ') : '100% 100%'}` }),
    ...(url && tint && { filter: `url("#ddz-${tint}")` }), ...(alpha !== undefined && { opacity: alpha }),
    ...((flip || turn) && { transform: `${flip ? 'scaleX(-1) ' : ''}rotate(${turn ?? 0}deg)` }) }} />;
}

export function Words({ box, size, color, end, children }: { box: Box; size: number; color?: string; end?: 'left' | 'right'; children: ReactNode }) {
  return <b className={s.words} style={{ ...place(box), fontSize: `max(12px, ${px(size)})`, color,
    justifyContent: end === 'left' ? 'flex-start' : end === 'right' ? 'flex-end' : 'center' }}><span>{children}</span></b>;
}

function Group({ at: [x, y], bottom, label, className, children }: { at: readonly [number, number]; bottom?: boolean; label?: string; className?: string | undefined; children: ReactNode }) {
  return <div className={s.group} data-from={bottom ? 'bottom' : undefined} role={label ? 'group' : undefined} aria-label={label}
    style={{ '--gx': x, '--gy': bottom ? y : -y } as CSSProperties}>{className ? <div className={className}>{children}</div> : children}</div>;
}

function Key({ box, label, off, onPress, children }: { box: Box; label: string; off?: string | null; onPress: () => void; children: ReactNode }) {
  return <button type="button" className={s.key} style={place(box)} data-region aria-label={label} aria-disabled={off ? true : undefined}
    title={off ?? undefined} onClick={() => { if (!off) onPress(); }}><span className={s.centre}>{children}</span></button>;
}

function Face({ id, faces }: { id: number; faces: CardFaces | null }) {
  if (id >= 52) return <JokerCard big={id === 53} faces={faces} />;
  return <TableCard faces={faces} card={{ rank: (Math.floor(id / 4) + 2) % 13 + 1, suit: SUITS[id % 4]!,
    uid: id, face_up: true, temp: false, enh: null }} />;
}

export function Cards({ cards, faces, width, step, x = 0, y = 0 }: { cards: number[]; faces: CardFaces | null; width: number; step: number; x?: number; y?: number }) {
  return <span className={s.cards} style={{ left: px(x), top: px(-y), '--card-w': px(width), '--step': px(step) } as CSSProperties}>
    {cards.map(id => <span key={id} className={h.front}><Face id={id} faces={faces} /></span>)}</span>;
}

/** 军阀's badge or 拓荒者's, on the game's green square. */
function Role({ landlord, x }: { landlord: boolean; x: number }) {
  return <><Part art="bg_common_r10_shadown_p2" box={[x, -9.25, 100, 100.5]} tint="green" />
    <Part art={landlord ? '128' : '131'} box={[x, 0, landlord ? 64 : 56, landlord ? 64 : 56]} tint="black" /></>;
}

/** The count of a hand, beside the game's card icon. */
const Count = ({ n, x, y, size }: { n: number; x: number; y: number; size: number }) => <>
  <Part art="103" box={[x, y - 3, size * 1.47, size * 1.47]} />
  <Words box={[x + size * 1.65, y, size * 1.8, size * 1.25]} size={size} end="left">{n}</Words></>;

/** The width of one line, in em: a CJK character is 1. */
const ems = (text: string) => [...text].reduce((n, c) => n + (c > '⺀' ? 1 : 0.58), 0);

function Bubble({ x, down, children }: { x: number; down?: boolean; children: string }) {
  const width = 76 + 26 * Math.max(2, ems(children));
  return <span className={s.bubble}><Part art="292" box={[x, -2, width + 24, 50]} />
    {down && <Part art="291" box={[x, -33, 48, 24]} />}
    <Part art="29" box={[x - width / 2 + 24, 1, 28, 28]} tint="yellow" />
    <Words box={[x + 16, 0, width - 48, 34]} size={26} color={TINTS.yellow}>{children}</Words></span>;
}

function Player({ side, name, head, count, landlord, said, waits }: {
  side: -1 | 1; name: string; head: string | undefined; count: number; landlord: boolean | null; said: string | null; waits: boolean;
}) {
  const end = side < 0 ? 'right' as const : 'left' as const;
  return <Group at={[side * 790, 553]} label={name}>
    <Part art="bg_common_r8_shadown_p2" box={[0, -9, 318, 104]} tint="plate" alpha={0.86} />
    {waits && <Part box={[0, -38, 290, 4]} tint="yellow" />}
    <span className={s.part} style={{ left: px(-side * 103 - 46), top: px(-46) }}><Avatar className={s.avatar} src={head} /></span>
    <Words box={[side * 41, 18, 196, 34]} size={24} end={end}>{name}</Words>
    <Count n={count} x={side < 0 ? 0 : -35} y={-18} size={30} />
    {landlord !== null && <Role landlord={landlord} x={-side * 189} />}
    {waits ? <Part art="252" box={[-side * 285, 0, 100, 80]} /> : said && <Bubble x={-side * 325}>{said}</Bubble>}
  </Group>;
}

const CHECKS = [[18, 'yellow'], [54, 'soft'], [-54, 'yellow'], [-18, 'soft']] as const;

/** What was played last, in the game's banner of its kind. */
function Toast({ kind, children }: { kind: string | null; children: string }) {
  const bomb = kind === 'bomb', rocket = kind === 'rocket', half = Math.max(bomb || rocket ? 250 : 200, 15 * ems(children) + 50);
  return <Group at={[0, 392]} className={s.toast}>
    <Part box={[0, 0, half * 2, 54]} tint="dark" alpha={0.94} />
    {rocket ? <>
      <Part art="152" box={[0, 0, 272, 40]} tint="black" alpha={0.3} />
      <Part box={[0, -23, 500, 8]} tint="yellow" /><Part box={[0, 23, 500, 8]} tint="soft" />
      <Part art="161" box={[-300, 0, 264, 264]} /><Part art="162" box={[-309, 0, 124, 148]} /><Part art="163" box={[-266, -2, 124, 148]} />
    </> : bomb ? <>
      <Part art="151" box={[177, 1, 152, 52]} tint="black" alpha={0.25} /><Part art="151" box={[-177, 1, 152, 52]} tint="black" alpha={0.25} flip />
      <Part box={[0, -24, 500, 6]} tint="yellow" /><Part box={[-125, -24, 250, 6]} tint="soft" />
      <Part art="159" box={[-300, 0, 124, 124]} /><Part art="159" box={[-300, 0, 124, 124]} turn={35} /><Part art="160" box={[-282, 6, 76, 76]} />
    </> : <>
      <Part art="150" box={[half - 72, 0, 144, 54]} tint="black" alpha={0.25} />
      {CHECKS.map(([x, tint]) => <Part key={x} art="148" box={[x + Math.sign(x) * half, 0, 40, 60]} tint={tint} />)}
      <Part art="149" box={[24 - half, 0, 20, 20]} alpha={0.5} />
      <Part box={[0, -25, half * 2, 4]} tint="yellow" />
    </>}
    <Words box={[0, 0, half * 2 - 80, 40]} size={30}>{children}</Words>
  </Group>;
}

export function LandlordTable({ game: g, busy, run, faces, names, heads, onLeave, onTypes }: {
  game: Match; busy: boolean; faces: CardFaces | null; names: string[]; heads: (string | undefined)[];
  run: (key: string, request: () => Promise<WireTable>) => Promise<void>; onLeave: () => void; onTypes: () => void;
}) {
  const { t } = useTranslation('play');
  const [pick, select] = useState({ revision: -1, cards: [] as number[] });
  const chosen = pick.revision === g.revision ? pick.cards : [];
  const mine = g.turn === 0, bidding = g.phase === 'bid', follows = g.lead !== null;
  const act = (action: 'call' | 'decline' | 'pass' | 'play') => void run(action, () =>
    playLandlord({ action, revision: g.revision, ...(action === 'play' ? { cards: chosen } : {}) }));
  const off = busy ? t('reason.busy') : null;
  const landlord = (i: number) => (g.landlord === null ? null : g.landlord === i);
  // From the shown hint to the one after it, from any other selection to the first.
  const hint = (g.hints.findIndex(cards => cards.length === chosen.length && cards.every(c => chosen.includes(c))) + 1) % g.hints.length;
  /** What a seat said last, or how few cards it has left. */
  const said = (i: number) => {
    const last = g.history.findLast(row => row.seat === i);
    if (last && last.action !== 'play' && (bidding || last.action === 'pass')) return t(`ddz.${last.action}`);
    return !bidding && g.counts[i]! <= 2 ? t('ddz.remaining', { n: g.counts[i]! }) : null;
  };
  const target = follows ? g.history.findLast(row => row.action === 'play') : undefined;
  const turn = bidding ? 'bid' : follows ? 'follow' : 'lead';
  const role = g.landlord === null ? '' : `${t(g.landlord === g.turn ? 'ddz.landlord' : 'ddz.farmer')} · `;
  const stop = bidding ? 'decline' as const : 'pass' as const, go = bidding ? 'call' as const : 'play' as const;
  const own = said(0);
  return <>
    <Tints />
    <p className={s.said} role="status">{role}{t(`ddz.${turn}`, { name: names[g.turn]! })}{mine && !bidding && !g.playable && ` · ${t('ddz.none')}`}</p>

    <Group at={[-829, 662]}><Key box={[0, 0, 215, 80]} label={t('key.leave')} off={off} onPress={onLeave}>
      <Part art="bg_common_shadow_r0_p2_02" box={[0, 1, 216, 66]} />
      <Part art="deco_mainhud_exit_icon" box={[-70, -1, 36, 44]} tint="black" />
      <Words box={[19.6, 2.75, 125, 45]} size={28} color={TINTS.black}>{t('key.leave')}</Words>
    </Key></Group>
    <Group at={[807, 662]}><Key box={[0, 0, 260, 54]} label={t('ddz.types')} onPress={onTypes}>
      <Part art="111" box={[0, 0, 272, 68]} /><Part art="110" box={[-86.9, -4.3, 104, 104]} />
      <Part art="112" box={[90.7, 0, 28, 28]} alpha={0.3} /><Words box={[9, -1, 130, 34]} size={26}>{t('ddz.types')}</Words>
    </Key></Group>

    <Group at={[0, 553]} label={t('ddz.kitty')}>
      <Part art="108" box={[-12.3, -14, 436, 124]} /><Part box={[-13, 20, 428, 12]} tint="yellow" />
      <Part art="107" box={[-13, 20, 428, 16]} tint="green" tile={[232, 16]} /><Part art="105" box={[-77, -49, 304, 20]} />
      <Part art="45" box={[-163, 0, 112, 176]} /><Part art="47" box={[-112, -59, 34, 34]} />
      {g.landlord !== null ? <Cards cards={g.kitty} faces={faces} width={85.7} step={98} x={51} y={-22} /> :
        faces && <span className={s.cards} style={{ left: px(51), top: px(22), '--card-w': px(85.7), '--step': px(98) } as CSSProperties}>
          {[0, 1, 2].map(i => <span key={i} className={h.front}><GameCardBack faces={faces} /></span>)}</span>}
    </Group>

    {([[2, -1], [1, 1]] as const).map(([i, side]) => <Player key={i} side={side} name={names[i]!} head={heads[i]} count={g.counts[i]!}
      landlord={landlord(i)} said={said(i)} waits={g.turn === i} />)}

    {target?.kind ? <Toast key={`${target.seat}-${g.target.join()}`} kind={target.kind}>{t(`ddz.kinds.${target.kind}`)}</Toast>
      : bidding && g.deal > 1 && <Toast kind={null}>{t('ddz.redeal')}</Toast>}
    {target?.kind && <Group at={[target.seat === 0 ? 0 : target.seat === 2 ? -150 : 150, 252]}>
      <Cards cards={g.target} faces={faces} width={118} step={g.target.length > 10 ? 38 : 48} /></Group>}

    <Group at={[-782, 219]} bottom>
      {landlord(0) !== null && <Role landlord={landlord(0)!} x={-26} />}
      <Part art="bg_common_r8_shadown_p2" box={[84, -9, 152, 104]} tint="plate" alpha={0.86} />
      <Count n={g.counts[0]!} x={52} y={0} size={34} />
      {own && !mine && <Bubble x={250}>{own}</Bubble>}
    </Group>
    {mine && !bidding && !g.playable && <Group at={[0, 226]} bottom className={s.toast}>
      <Part box={[0, 0, 400, 54]} tint="dark" alpha={0.94} /><Part box={[0, -25, 400, 4]} tint="yellow" />
      <Words box={[0, 0, 360, 40]} size={30}>{t('ddz.none')}</Words></Group>}

    <Group at={[-600, 118]} bottom>{mine && (bidding || follows) ? <Key box={[-522, 0, 1044, 94]} label={t(`ddz.${stop}`)} off={off} onPress={() => act(stop)}>
      <Part art="05" box={[9, -12, 1070, 124]} tint="dark" flip /><Part art="13" box={[548, -8, 36, 112]} tint="dark" />
      <Part art={!bidding && !g.playable ? '125' : '101'} box={[422, 0, 144, 88]} />
      <Words box={[235, -8, 200, 48]} size={36} end="right">{t(`ddz.${stop}`)}</Words><Part art="03" box={[313, -34, 44, 12]} alpha={0.4} />
    </Key> : <><Part art="12" box={[-513, -12, 1070, 124]} flip /><Part art="11" box={[-104, -11, 184, 48]} /></>}</Group>
    <Group at={[600, 118]} bottom>{mine && (bidding || g.playable) ? <Key box={[522, 0, 1044, 94]} label={t(`ddz.${go}`)}
      off={off ?? (!bidding && !chosen.length ? t('reason.notNow') : null)} onPress={() => act(go)}>
      <Part art="05" box={[-9, -12, 1070, 124]} tint="yellow" /><Part art="01" box={[-548, -14, 36, 112]} tint="yellow" />
      {bidding ? <Part art="100" box={[-418, 0, 144, 88]} tint="black" /> : <>
        <Part art="99_1" box={[-462, -0.6, 52, 73]} tint="black" />
        {([[16.2, 0.8, 15], [24.1, 0.6, 30], [30.4, 0.4, 45]] as const).map(([x, y, turn]) => <Part key={turn} art="02_3" box={[x - 418, y, 50, 72]} tint="black" turn={turn} />)}
        <Part box={[-408, 0, 30, 31]} tint="yellow" /><Part art="02_2" box={[-408, 0.2, 50, 72]} tint="black" /></>}
      <Words box={[-235, -8, 200, 48]} size={36} end="left" color={TINTS.black}>{t(`ddz.${go}`)}</Words><Part art="03" box={[-313, -34, 44, 12]} alpha={0.6} />
    </Key> : <><Part art="12" box={[513, -12, 1070, 124]} /><Part art="11" box={[104, -11, 184, 48]} flip /></>}</Group>
    {mine && !bidding && !!g.hints.length && <Group at={[660, 224]} bottom><Key box={[0, 0, 86, 86]} label={t('ddz.hint')} off={off}
      onPress={() => select({ revision: g.revision, cards: g.hints[hint]! })}>
      <Part art="165" box={[0, -9, 108, 108]} tint="yellow" /><Part art="164" box={[0, 0, 92, 92]} /><Part art="166_2" box={[0, 0, 31, 46]} tint="black" />
    </Key></Group>}

    <ol className={s.hand} aria-label={t('aria.handUser')} style={{ '--count': g.hand.length } as CSSProperties}>
      {g.hand.map((id, i) => <li key={id} className={h.slot} data-fresh={faces && bidding || undefined}
        style={{ position: 'relative', left: 'auto', '--a': '0deg', '--n': i / 5 } as CSSProperties}>
        <button type="button" data-region aria-pressed={chosen.includes(id)} disabled={!mine || busy || bidding}
          onClick={() => select({ revision: g.revision, cards: chosen.includes(id) ? chosen.filter(c => c !== id) : [...chosen, id] })}>
          <span className={h.flip}>
            <span className={h.front}><Face id={id} faces={faces} /></span>
            {faces && <span className={h.rear}><GameCardBack faces={faces} /></span>}
          </span>
        </button>
      </li>)}
    </ol>
  </>;
}
