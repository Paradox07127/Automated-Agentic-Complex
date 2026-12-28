// The pieces of the game's own table HUD both games are laid out with. Every `box` is [x, y, width, height] of the prefab: from
// the group's middle, y up; one unit is --t.
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { hud } from './gameUi';
import s from './parts.module.css';

export type Box = readonly [x: number, y: number, width: number, height: number];
type Slice = readonly [top: number, right: number, bottom: number, left: number];

export const px = (n: number) => `calc(${n} * var(--t))`;
const place = ([x, y, w, height]: Box): CSSProperties => ({ left: px(x - w / 2), top: px(-y - height / 2), width: px(w), height: px(height) });

/** The game multiplies its white sprites by a colour, their black shadows stay. */
export const TINTS = { yellow: '#FFF100', green: '#98DE65', blue: '#1A87F1', teal: '#00EFBB', pink: '#F21779', red: '#FF4145', dark: '#2F2F2F', plate: '#222222',
  black: '#000000', soft: '#94D861', tab: '#FFEB55', leaf: '#06841E', grey: '#444444' } as const;
export type Tint = keyof typeof TINTS;
export const Tints = () => (
  <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
    {Object.entries(TINTS).map(([name, hex]) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      return (
        <filter key={name} id={`cards-${name}`} colorInterpolationFilters="sRGB">
          <feColorMatrix values={`${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 1 0`} />
        </filter>
      );
    })}
  </svg>
);

/** The borders of the nine-sliced sprites, in their pixels. */
const SLICE: Readonly<Record<string, Slice>> = {
  deco_card_game_hud_05: [0, 45, 0, 52], deco_card_game_hud_12: [0, 47, 0, 52], deco_card_game_hud_108: [0, 12, 0, 86],
  deco_card_game_hud_292: [26, 35, 30, 35], bg_common_r8_shadown_p2: [21, 29, 37, 28], bg_common_r10_shadown_p2: [18, 25, 32, 25],
  bg_common_shadow_r0_p2_02: [15, 15, 15, 15], deco_card_game_hud_137: [0, 99, 0, 19], deco_card_game_hud_185: [0, 400, 0, 33],
  bg_collection_tag_r16: [0, 21, 0, 21], bg_common_r8_2: [20, 20, 20, 20],
};

/** A sprite of the prefab; `art` a number: of the card game's own HUD. Without `art` a plain rectangle. */
export function Part({ art, box, tint, alpha, tile, flip, turn }: {
  art?: string; box: Box; tint?: Tint | undefined; alpha?: number; tile?: readonly [number, number]; flip?: boolean; turn?: number;
}) {
  const name = art && /^\d/.test(art) ? `deco_card_game_hud_${art}` : art;
  const slice = name && SLICE[name], url = name && `url("${hud(name)}")`;
  return <i className={s.part} aria-hidden="true" style={{ ...place(box),
    ...(!url ? { background: tint && TINTS[tint] } : slice
      ? { borderStyle: 'solid', borderWidth: 0, borderImage: `${url} ${slice.join(' ')} fill / ${slice.map(px).join(' ')} stretch` }
      : { background: `${url} 0 0 / ${tile ? tile.map(px).join(' ') : '100% 100%'}` }),
    ...(url && tint && { filter: `url("#cards-${tint}")` }), ...(alpha !== undefined && { opacity: alpha }),
    ...((flip || turn) && { transform: `${flip ? 'scaleX(-1) ' : ''}rotate(${turn ?? 0}deg)` }) }} />;
}

/** Text in its box; one too long for it is set smaller, as the game's best fit does, down to the smallest readable size. */
export function Words({ box, size, color, end, children }: { box: Box; size: number; color?: string; end?: 'left' | 'right'; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const e = ref.current!, text = e.firstElementChild!;
    e.style.setProperty('--fit', '1');
    e.style.setProperty('--fit', `${Math.min(1, (e.clientWidth - 1) / text.scrollWidth) || 1}`);
  }, [children, size, box]);
  return <b ref={ref} className={s.words} style={{ ...place(box), fontSize: `max(12px, calc(${size} * var(--t) * var(--fit, 1)))`, color,
    justifyContent: end === 'left' ? 'flex-start' : end === 'right' ? 'flex-end' : 'center' }}><span>{children}</span></b>;
}

/** Its place from the middle of her cards, or with `bottom` from the page's bottom. */
export function Group({ at: [x, y], bottom, label, who, className, children }: {
  at: readonly [number, number]; bottom?: boolean; label?: string | undefined; who?: string; className?: string | undefined; children: ReactNode;
}) {
  return <div className={s.group} data-from={bottom ? 'bottom' : undefined} role={label ? 'group' : undefined} aria-label={label} data-who={who}
    style={{ '--gx': x, '--gy': bottom ? y : -y } as CSSProperties}>{className ? <div className={className}>{children}</div> : children}</div>;
}

export function Key({ box, label, off, onPress, children }: { box: Box; label: string; off?: string | null; onPress: () => void; children: ReactNode }) {
  return <button type="button" className={s.key} style={place(box)} data-region aria-label={label} aria-disabled={off ? true : undefined}
    title={off ?? undefined} onClick={() => { if (!off) onPress(); }}><span className={s.centre}>{children}</span></button>;
}

/** 离场, the game's white plate, over the table's top left. */
export function Leave({ off, onPress }: { off: string | null; onPress: () => void }) {
  const { t } = useTranslation('play');
  return <Group at={[-829, 662]}><Key box={[0, 0, 215, 80]} label={t('key.leave')} off={off} onPress={onPress}>
    <Part art="bg_common_shadow_r0_p2_02" box={[0, 1, 216, 66]} />
    <Part art="deco_mainhud_exit_icon" box={[-70, -1, 36, 44]} tint="black" />
    <Words box={[19.6, 2.75, 125, 45]} size={28} color={TINTS.black}>{t('key.leave')}</Words>
  </Key></Group>;
}

const CAPS = { yellow: ['01', 36, 112], dark: ['13', 36, 112], blue: ['259', 28, 100] } as const;

/** The game's long key that runs off the page's side, at the table's lower left or right; without `label` its empty place.
 *  `icon` is drawn from the middle of the icon's place. */
export function Bar({ side, tint = 'yellow', label, off, icon, onPress, children }: {
  side: 'left' | 'right'; tint?: keyof typeof CAPS; label?: string | undefined; off?: string | null; icon?: ReactNode; onPress?: () => void;
  /** Over the key: a tip. */
  children?: ReactNode;
}) {
  const k = side === 'left' ? -1 : 1, left = k < 0;
  const [cap, w, height] = CAPS[tint];
  return <Group at={[k * 600, 118]} bottom>
    {label && onPress ? <Key box={[k * 522, 0, 1044, 94]} label={label} off={off ?? null} onPress={onPress}>
      <Part art="05" box={[-k * 9, -12, 1070, 124]} tint={tint} flip={left} />
      {!left && <Part art="04" box={[-105, 0, 512, 94]} tint="black" alpha={0.55} />}
      <Part art={cap} box={[-k * 548, -10, w, height]} tint={tint} />
      <span className={s.icon} style={{ left: px(-k * 420) }}>{icon}</span>
      <Words box={[-k * 256, -4, 158, 52]} size={36} end={left ? 'right' : 'left'} color={tint === 'yellow' ? TINTS.black : '#FFFFFF'}>{label}</Words>
      <Part art="03" box={[-k * 313, -34, 44, 12]} tint={tint === 'yellow' ? 'black' : undefined} alpha={0.5} />
    </Key> : <><Part art="12" box={[k * 513, -12, 1070, 124]} flip={left} /><Part art="11" box={[k * 104, -11, 184, 48]} flip={!left} /></>}
    {children}
  </Group>;
}
