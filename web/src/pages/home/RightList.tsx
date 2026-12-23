import { memo, useCallback, useId, useMemo, useRef, type CSSProperties, type FocusEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconName } from '../../ui';
import { WatchDeco, WatchKey } from '../../ui/game';
import { arcX, at, C, KEY, LIST, LIST_LINES, LIST_SHIFT, listKey, listMax, ROW, type Box } from './geometry';
import { useListScroll } from './useListScroll';
import { usePageHidden } from './watchMotion';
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

const VIEW = LIST.bottom - LIST.top;
/** The band where a row centre counts as in view: inside the fades. */
const IN = [LIST.top + LIST.fade, LIST.bottom - LIST.fade] as const;
/** CONTROLLER_SCROLL_FINE_TUNE_VALUE: a key scrolled into view brings this much of a row more with it. */
const PEEK = 0.05 * ROW.pitch;
/** 「另有 N 项」 under the bottom line while keys wait below the window. */
const MORE: Box = { left: LIST_LINES[1].left, top: LIST_LINES[1].top + LIST_LINES[1].height, width: LIST_LINES[1].width, height: 16 };
const MORE_STYLE: CSSProperties = at(MORE);
/** Extra clearance below the key face for the shifted shadow plate before skipping the edge fade mask. */
const PLATE_CLEARANCE = 8;

/** The pointer's band over the list of `w` wide keys: the column's width along its arc, the window's height; wheel and drag
 *  scroll there. */
function hitStyle(w: number): CSSProperties {
  const ys = Array.from({ length: 13 }, (_, i) => LIST.top + (VIEW * i) / 12);
  // 8 px past the row's outer key edges (listKey).
  const left = ys.map((y) => [arcX(y) - KEY.w - KEY.gap / 2 - 8, y] as const);
  const right = ys.map((y) => [arcX(y) + 2 * w - KEY.w + KEY.gap / 2 + 8, y] as const).reverse();
  const xs = [...left, ...right].map(([x]) => x);
  const b: Box = { left: Math.min(...xs), top: LIST.top, width: Math.max(...xs) - Math.min(...xs), height: VIEW };
  const pts = [...left, ...right].map(([x, y]) => `${(x - b.left).toFixed(1)}px ${(y - LIST.top).toFixed(1)}px`);
  return { ...at({ ...b, left: b.left + C.x, top: b.top + C.y }), clipPath: `polygon(${pts.join(', ')})` };
}
const HIT_STYLE = { [KEY.w]: hitStyle(KEY.w), [KEY.wide]: hitStyle(KEY.wide) };

/** A deco line fixed over or under the list (deco_arrowline, 392×32, the bottom one turned over): a line fading out at
 *  both ends, a chevron over a small mound pointing out of the list, and the red dot of the keys out of view that way. */
const Line = memo(function Line({ box, dot, which }: { box: Box; dot: boolean; which: 'up' | 'down' }) {
  const id = useId();
  const boxStyle = useMemo(() => at(box), [box]);
  return (
    <WatchDeco part={which === 'up' ? 'arrowLineUp' : 'arrowLineDown'} className={styles.line} style={boxStyle} data-line={which} aria-hidden="true">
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
    </WatchDeco>
  );
});

interface RightKeyProps {
  left: number;
  top: number;
  width: number;
  height: number;
  clipTop: number | null;
  clipBottom: number | null;
  out: boolean;
  icon: IconName;
  title: string;
  hotkey?: string | undefined;
  off?: string | undefined;
  dormant?: string | undefined;
  dot?: string | undefined;
  onClick: () => void;
}

const RightKey = memo(function RightKey({ left, top, width, height, clipTop, clipBottom, out, icon, title, hotkey, off, dormant, dot, onClick }: RightKeyProps) {
  const box = useMemo<Box>(() => ({ left, top, width, height }), [left, top, width, height]);
  const clip = useMemo(
    () => (clipTop != null && clipBottom != null ? { top: clipTop, bottom: clipBottom, fade: LIST.fade } : undefined),
    [clipTop, clipBottom],
  );
  return (
    <WatchKey
      box={box}
      shift={LIST_SHIFT}
      contour
      icon={icon}
      title={title}
      hotkey={hotkey}
      off={off}
      dormant={dormant}
      dot={dot}
      clip={clip}
      out={out}
      onClick={onClick}
    />
  );
});

/**
 * The watch's right column: two keys a row in a window that scrolls up and down without a bar, five rows in view; a key
 * whose middle is out of the window is not drawn, and the count of those below shows under the bottom line. Each row
 * moves along the column's arc as it scrolls; keys fade out at the window's ends.
 * Tab or the arrow keys bring a key out of view in. `scale` is the stage's on screen.
 */
export function RightList({ keys, scale, style }: { keys: ListKey[]; scale: number; style: CSSProperties }) {
  const { t, i18n } = useTranslation(['home', 'common']);
  const keyW = i18n.resolvedLanguage?.startsWith('zh') ? KEY.w : KEY.wide;
  const max = listMax(keys.length);
  const scroll = useListScroll(max, VIEW, scale);
  const root = useRef<HTMLDivElement>(null);
  const hidden = usePageHidden();

  // Keep per-key click wrappers stable across parent ticks while always invoking the latest handler.
  const latestClicks = useRef(new Map<string, () => void>());
  const stableClicks = useRef(new Map<string, () => void>());
  latestClicks.current.clear();
  for (const k of keys) {
    latestClicks.current.set(k.id, k.onClick);
    if (!stableClicks.current.has(k.id)) {
      const id = k.id;
      stableClicks.current.set(id, () => latestClicks.current.get(id)?.());
    }
  }

  const { placed, dotAbove, dotBelow, below, rows } = useMemo(() => {
    const nextPlaced = keys.map((key, i) => {
      const { box, y } = listKey(i, scroll.pos, keyW);
      const out = y < IN[0] || y > IN[1];
      const rawTop = C.y + LIST.top - box.top;
      const rawBottom = C.y + LIST.bottom - box.top;
      // Only keys intersecting the top or bottom fade bands need mask-image + clip-path compositor layers.
      const needsClip = !out && (rawTop + LIST.fade > 0 || rawBottom - LIST.fade < box.height + PLATE_CLEARANCE);
      return {
        key,
        box,
        y,
        out,
        clipTop: needsClip ? rawTop : null,
        clipBottom: needsClip ? rawBottom : null,
      };
    });
    let aboveDot = false;
    let belowDot = false;
    let belowCount = 0;
    for (const p of nextPlaced) {
      if (!p.out) continue;
      if (p.y < IN[0]) {
        if (p.key.dot) aboveDot = true;
      } else if (p.y > IN[1]) {
        belowCount += 1;
        if (p.key.dot) belowDot = true;
      }
    }
    const nextRows = Array.from({ length: Math.ceil(nextPlaced.length / 2) }, (_, r) => nextPlaced.slice(r * 2, r * 2 + 2));
    return { placed: nextPlaced, dotAbove: aboveDot, dotBelow: belowDot, below: belowCount, rows: nextRows };
  }, [keys, scroll.pos, keyW]);

  const placedRef = useRef(placed);
  placedRef.current = placed;
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;

  const buttons = () => [...(root.current?.querySelectorAll<HTMLButtonElement>('[data-stub="WatchKey"] button') ?? [])];
  // The first row under the window comes up to its top, as a key taking focus there would.
  const more = () => {
    const first = placedRef.current.find((p) => p.y > IN[1]);
    if (first) scroll.reveal(scroll.pos + (first.y - KEY.h / 2 - IN[0]) - PEEK);
  };
  const onFocus = useCallback((e: FocusEvent) => {
    const i = buttons().indexOf(e.target as HTMLButtonElement);
    if (i < 0) return;
    const item = placedRef.current[i];
    if (!item) return;
    const y = item.y;
    const s = scrollRef.current;
    if (y - KEY.h / 2 < IN[0]) s.reveal(s.pos - (IN[0] - (y - KEY.h / 2)) - PEEK);
    else if (y + KEY.h / 2 > IN[1]) s.reveal(s.pos + (y + KEY.h / 2 - IN[1]) + PEEK);
  }, []);
  // Up and down go a row, left and right across one; disabled keys are passed over.
  const onKeyDown = useCallback((e: KeyboardEvent) => {
    const step = { ArrowUp: -2, ArrowDown: 2, ArrowLeft: -1, ArrowRight: 1 }[e.key];
    const all = buttons();
    const i = all.indexOf(e.target as HTMLButtonElement);
    if (!step || i < 0) return;
    for (let j = i + step; j >= 0 && j < all.length; j += step) {
      if (Math.abs(step) === 1 && Math.floor(j / 2) !== Math.floor(i / 2)) return;
      if (all[j]!.disabled) continue;
      e.preventDefault();
      all[j]!.focus();
      return;
    }
  }, []);

  return (
    <div
      ref={root}
      className={styles.list}
      style={style}
      data-hidden={hidden || undefined}
      role="group"
      aria-label={t('right.label')}
      onWheel={scroll.onWheel}
      onPointerDown={scroll.onPointerDown}
      onClickCapture={scroll.onClickCapture}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
    >
      <span className={styles.hit} style={HIT_STYLE[keyW]} aria-hidden="true" data-guide="home-tools" />
      {rows.map((pair, r) => (
        // Keyed by row: a key coming or going must not remount a group the entrance clip is playing; the entrance flashes
        // and brings the group forward as one.
        <div key={r} className={styles.group} data-g={`group${r + 1}`}>
          {pair.map(({ key, box, clipTop, clipBottom, out }) => (
            <RightKey
              key={key.id}
              left={box.left}
              top={box.top}
              width={box.width}
              height={box.height}
              clipTop={clipTop}
              clipBottom={clipBottom}
              out={out}
              icon={key.icon}
              title={key.title}
              hotkey={key.hotkey}
              off={key.off}
              dormant={key.dormant}
              dot={key.dot}
              onClick={stableClicks.current.get(key.id)!}
            />
          ))}
        </div>
      ))}
      <Line box={LIST_LINES[0]} dot={dotAbove} which="up" />
      <Line box={LIST_LINES[1]} dot={dotBelow} which="down" />
      {below > 0 && (
        <button type="button" className={styles.more} style={MORE_STYLE} onClick={more}>
          {t('right.more', { count: below })}
        </button>
      )}
    </div>
  );
}
