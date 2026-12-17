import { useId, useRef, type CSSProperties, type FocusEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconName } from '../../ui';
import { WatchKey } from '../../ui/game';
import { arcX, C, KEY, KEY_SHIFT, LIST, LIST_LINES, listHead, listKey, listMax, listRows, ROW, type Box } from './geometry';
import { Group } from './Tiles';
import { useListScroll } from './useListScroll';
import styles from './RightList.module.css';

export interface ListKey {
  id: string;
  icon: IconName;
  title: string;
  hotkey?: string | undefined;
  /** Why this machine cannot do it: the key is disabled. */
  off?: string | undefined;
  /** Its plug-in is off: drawn locked at the list's end, it opens the switch; the text says so on hover and to screen readers. */
  dormant?: string | undefined;
  /** A red dot on the key, and on the line over or under the list while the key is out of view. */
  dot?: string | undefined;
  onClick: () => void;
}

/** A run of keys from a row of its own, under its heading if it has one. */
export interface ListGroup {
  id: string;
  head?: string | undefined;
  keys: ListKey[];
}

const at = (b: Box): CSSProperties => ({ left: b.left, top: b.top, width: b.width, height: b.height });
const VIEW = LIST.bottom - LIST.top;
/** The band where a row centre counts as in view: inside the fades. */
const IN = [LIST.top + LIST.fade, LIST.bottom - LIST.fade] as const;
/** CONTROLLER_SCROLL_FINE_TUNE_VALUE: a key scrolled into view brings this much of a row more with it. */
const PEEK = 0.05 * ROW.pitch;
/** 「另有 N 项」 under the bottom line while keys wait below the window. */
const MORE: Box = { left: LIST_LINES[1].left, top: LIST_LINES[1].top + LIST_LINES[1].height, width: LIST_LINES[1].width, height: 16 };

/** The pointer's band over the list: the column's width along its arc, the window's height; wheel and drag scroll there. */
function hitArea(): { box: Box; clip: string } {
  const ys = Array.from({ length: 13 }, (_, i) => LIST.top + (VIEW * i) / 12);
  const pad = KEY.w + 10;
  const left = ys.map((y) => [arcX(y) - pad, y] as const);
  const right = ys.map((y) => [arcX(y) + pad, y] as const).reverse();
  const xs = [...left, ...right].map(([x]) => x);
  const b: Box = { left: Math.min(...xs), top: LIST.top, width: Math.max(...xs) - Math.min(...xs), height: VIEW };
  const pts = [...left, ...right].map(([x, y]) => `${(x - b.left).toFixed(1)}px ${(y - LIST.top).toFixed(1)}px`);
  return { box: { ...b, left: b.left + C.x, top: b.top + C.y }, clip: `polygon(${pts.join(', ')})` };
}
const HIT = hitArea();

/** A deco line fixed over or under the list (deco_arrowline, 392×32, the bottom one turned over): a line fading out at
 *  both ends, a chevron over a small mound pointing out of the list, and the red dot of the keys out of view that way. */
function Line({ box, dot, which }: { box: Box; dot: boolean; which: 'up' | 'down' }) {
  const id = useId();
  return (
    <span className={styles.line} style={at(box)} data-line={which} aria-hidden="true">
      <svg viewBox="0 0 392 32" width={box.width} height={box.height} preserveAspectRatio="none">
        <defs>
          <linearGradient id={id}>
            <stop offset="0" className={styles.fadeEnd} />
            <stop offset="0.33" className={styles.fadeMid} />
            <stop offset="0.67" className={styles.fadeMid} />
            <stop offset="1" className={styles.fadeEnd} />
          </linearGradient>
        </defs>
        <rect className={styles.band} x={40} y={22} width={312} height={5} />
        <rect x={0} y={27} width={392} height={2.5} fill={`url(#${id})`} />
        <path className={styles.mound} d="M181 29 196 20 211 29Z" />
        <path className={styles.chevron} d="M180 19.5 196 6 212 19.5" />
      </svg>
      {dot && <i className={styles.dot} />}
    </span>
  );
}

/**
 * The watch's right column: two keys a row, each group from a row of its own under its heading, in a window that scrolls up and down without a bar, five rows in view; a key
 * whose middle is out of the window is not drawn, and the count of those below shows under the bottom line. Each row
 * moves along the column's arc as it scrolls; keys fade out at the window's ends.
 * Tab or the arrow keys bring a key out of view in. `scale` is the stage's on screen.
 */
export function RightList({ groups, scale, style }: { groups: ListGroup[]; scale: number; style: CSSProperties }) {
  const { t } = useTranslation(['home', 'common']);
  const rows = listRows(groups.map((g) => g.keys.length));
  const max = listMax(rows.keys.at(-1)?.y ?? ROW.y0);
  const scroll = useListScroll(max, VIEW, scale);
  const root = useRef<HTMLDivElement>(null);
  const placed = groups.flatMap((g) => g.keys).map((key, i) => {
    const { y: y0, col } = rows.keys[i]!;
    const { box, y } = listKey(y0, col, scroll.pos);
    return { key, box, y, y0, col, out: y < IN[0] || y > IN[1] };
  });
  // Each heading goes in with its group's first row.
  const heads = new Map<number, { text: string; box: Box; out: boolean }>();
  let first = 0;
  groups.forEach((g, i) => {
    if (i > 0 && g.head) {
      const { box, y } = listHead(rows.heads[i - 1]!, scroll.pos);
      heads.set(placed[first]!.y0, { text: g.head, box, out: y < IN[0] || y > IN[1] });
    }
    first += g.keys.length;
  });
  const dotAbove = placed.some((p) => p.key.dot && p.out && p.y < IN[0]);
  const dotBelow = placed.some((p) => p.key.dot && p.out && p.y > IN[1]);
  const below = placed.filter((p) => p.out && p.y > IN[1]).length;

  const buttons = () => [...(root.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
  const onFocus = (e: FocusEvent) => {
    const i = buttons().indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    const y = placed[i]!.y;
    if (y - KEY.h / 2 < IN[0]) scroll.reveal(scroll.pos - (IN[0] - (y - KEY.h / 2)) - PEEK);
    else if (y + KEY.h / 2 > IN[1]) scroll.reveal(scroll.pos + (y + KEY.h / 2 - IN[1]) + PEEK);
  };
  // Up and down go a row (to its one key where it has one), left and right across one; disabled keys are passed over.
  const onKeyDown = (e: KeyboardEvent) => {
    const all = buttons();
    const i = all.indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    const { y0, col } = placed[i]!;
    const across = { ArrowLeft: 0, ArrowRight: 1 }[e.key];
    const down = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    let to: number[] = [];
    if (across !== undefined) to = placed.flatMap((p, j) => (p.y0 === y0 && p.col === across && j !== i ? [j] : []));
    else if (down !== undefined) {
      const ys = [...new Set(placed.map((p) => p.y0))].filter((y) => (y - y0) * down > 0).sort((a, b) => (a - b) * down);
      to = ys.flatMap((y) => placed.flatMap((p, j) => (p.y0 === y ? [j] : [])).sort((a, b) => Number(placed[b]!.col === col) - Number(placed[a]!.col === col)));
    }
    const j = to.find((j) => !all[j]!.disabled);
    if (j === undefined) return;
    e.preventDefault();
    all[j]!.focus();
  };

  const lines = [...new Set(placed.map((p) => p.y0))].map((y0) => ({ head: heads.get(y0), pair: placed.filter((p) => p.y0 === y0) }));
  return (
    <div
      ref={root}
      className={styles.list}
      style={style}
      role="group"
      aria-label={t('right.label')}
      onWheel={scroll.onWheel}
      onPointerDown={scroll.onPointerDown}
      onClickCapture={scroll.onClickCapture}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
    >
      <span className={styles.hit} style={{ ...at(HIT.box), clipPath: HIT.clip }} aria-hidden="true" data-guide="home-tools" />
      {lines.map(({ head, pair }, r) => (
        // Keyed by row: a key coming or going must not remount a group the entrance clip is playing.
        <Group key={r} g={`group${r + 1}`}>
          {head && (
            <span className={styles.head} style={at(head.box)} data-out={head.out || undefined}>
              {head.text}
            </span>
          )}
          {pair.map(({ key, box, out }) => (
            <WatchKey
              key={key.id}
              box={box}
              shift={KEY_SHIFT}
              contour
              icon={key.icon}
              title={key.title}
              hotkey={key.hotkey}
              off={key.off}
              dormant={key.dormant}
              dot={key.dot}
              clip={{ top: C.y + LIST.top - box.top, bottom: C.y + LIST.bottom - box.top, fade: LIST.fade }}
              out={out}
              onClick={key.onClick}
            />
          ))}
        </Group>
      ))}
      <Line box={LIST_LINES[0]} dot={dotAbove} which="up" />
      <Line box={LIST_LINES[1]} dot={dotBelow} which="down" />
      {below > 0 && (
        <span className={styles.more} style={at(MORE)}>
          {t('right.more', { count: below })}
        </span>
      )}
    </div>
  );
}
