import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WHEEL_BOX } from '../../../../protocol/ui-bridge/desktop.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { gameClips } from '../../design/gameClips.generated';
import '../../i18n';
import { useGameClip } from '../fx/useGameClip';
import { Icon, type IconName } from '../Icon';
import styles from './GameWheel.module.css';

/** 轮盘的一格。 */
export interface GameWheelItem {
  id: string;
  label: string;
  icon: IconName;
  /** 指着这一格时中心写的一行作用 */
  desc?: string;
  /** 图标右上的橙色数 */
  count?: number;
  /** 做不了的原因：图标变禁用红，中心写原因，点了不关轮盘 */
  off?: string;
  /** 带 `off` 时点了仍执行（去打开让它能用的开关），不只显示原因 */
  offRuns?: boolean;
  /** 开着的开关：名字下一道黄线 */
  on?: boolean;
  /** 原地换成下一层的格：按住拖时在上面停 300 ms 也换 */
  deeper?: boolean;
}

/** 中心空闲时的三行。 */
export interface GameWheelCenter {
  /** 英文微标 */
  en: string;
  name: string;
  desc: string;
}

/** 桌面轮盘：从中心往外渐淡的暗晕（浅色桌面上外圈的白字也读得清）上，中间一块 170 px 黑盘写英文微标、名字、细线和状态，外面两道环（有游戏贴图时是快捷轮盘的环贴图），八项图标带名字和编号直接浮在环外；打开时各格从中心依次弹出；指着的格放大、名字下长出黄线、编号变黄，环上一枚黄箭头指过去，中心写名字和作用；指针在中心 30 px 里是取消、亮红环。一层 8 格以内，可以留空格（`null`，不画）；点了就执行，`deeper` 的格由外面原地换成下一层（`level` 变了，盘和中心留着，外圈的格转出、新的一圈转入），下一层的中心、Esc、Backspace 回上一层（`onBack`）。外壳转来的右键按住（`press`）拖选：松开在格上就执行那格，松开在中心回上一层（第一层时关），不到 250 ms、没离开过中心就留着、再点一格执行，其余关；停在 `deeper` 的格上 300 ms 就换层，换层后还停在同一格不再往下；停着的格换成了别的项（`id` 或名字变了），到时、松开都不执行；层不是这次停留换的（外面换掉的），这次按住作废、松开什么都不做；1–8 直接执行，←↑ / Shift+Tab 逆时针、→↓ / Tab 顺时针，Enter 执行，Esc、点中心、点轮盘外面、再按右键关。靠边时圆心平移让整盘留在屏内，平移后指针动过 4 px 才开始选格。深浅主题都画成深色。快捷轮盘和热键轮盘是这同一个。 */
export interface GameWheelProps {
  items: readonly (GameWheelItem | null)[];
  /** 中心空闲时：AGENTIC COMPLEX / 她的名字 / 待命 */
  center: GameWheelCenter;
  /** 圆心，相对外层定位框（铺满桌面的那一层）；不给时轮盘随排版放在原地 */
  origin?: { x: number; y: number };
  /** 外层定位框的大小，靠边平移用；默认窗口大小 */
  bounds?: { width: number; height: number };
  /** 外壳转来的、打开这个轮盘的那次右键按住：坐标同 clientX/Y，`up` 带按下到松开的毫秒数 */
  press?: WheelPress;
  /** 读屏名称 */
  label: string;
  /** 这一层的名字；变了外圈的格就换一圈 */
  level?: string;
  /** `index` 是格的位置，从 0 起 */
  onRun: (id: string, index: number) => void;
  /** 第一层之下：中心、Esc、Backspace 回上一层；没有时它们关轮盘 */
  onBack?: () => void;
  onClose: () => void;
}

/** Radii of the desktop ring: the shade fades out at 261, the line ring, the yellow arrow's centre, the slots' centres,
 *  the cancel circle and its red ring. */
const R = { shade: 261, line: 99, arrow: 122, icon: 178, cancel: 30, cancelRing: 60 } as const;
/** Shade alpha by radius share: 0.7 under the disc and its rings, about a fifth at the names so white names still read over
 *  a light desktop, gone at the edge. */
const SHADE: ReadonlyArray<readonly [number, number]> = [[0, 0.7], [0.48, 0.7], [0.68, 0.42], [0.85, 0.22], [1, 0]];
/** How far the wheel reaches from its centre: half a slot past the slots' circle. */
const EXTENT = R.icon + 48;
/** The outgoing level's slots stay this long while they turn out (GameWheel.module.css `gw-out`). */
const SWAP_MS = 200;
/** Room under the wheel for the key help line. */
const HELP = 32;
/** A press held longer than this, then released, picks; a shorter one leaves the wheel open. */
const TAP_MS = 250;
/** After the centre was moved off the pointer, the pointer must move this far before it selects. */
const SETTLE_PX = 4;
/** A held press resting this long on a `deeper` slot opens its level (menu-aim's delay). */
const REST_MS = 300;
const HALF = WHEEL_BOX / 2;
const SLOTS = 8;

const ang = (i: number) => -Math.PI / 2 + (i * Math.PI) / 4;
const pt = (r: number, a: number) => `${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`;
const arc = (r: number, a0: number, a1: number) => `M${pt(r, a0)}A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${pt(r, a1)}`;

type Sel = number | 'cancel' | null;

/** The held right button the shell forwards, in client px. */
export type WheelPress = { phase: 'move'; x: number; y: number } | { phase: 'up'; x: number; y: number; ms: number };

/** The slot under a point `dx`, `dy` from the centre: the centre circle cancels, anywhere else picks the nearest 45° sector. */
function wheelPick(dx: number, dy: number, count: number): Sel {
  if (Math.hypot(dx, dy) <= R.cancel) return 'cancel';
  const i = (((Math.round((Math.atan2(dy, dx) + Math.PI / 2) / (Math.PI / 4)) % SLOTS) + SLOTS) % SLOTS);
  return i < count ? i : null;
}

/** What tells two items apart: the dance and pose levels give all their items one id. */
const itemKey = (it: GameWheelItem | null | undefined) => (it ? `${it.id}\n${it.label}` : null);

/** The centre moved inward so the whole wheel and its help line stay inside `bounds`. */
function wheelCentre(o: { x: number; y: number }, bounds: { width: number; height: number }): { x: number; y: number } {
  return { x: clamp(o.x, EXTENT, bounds.width - EXTENT), y: clamp(o.y, EXTENT, bounds.height - EXTENT - HELP) };
}

export function GameWheel({ items, center, origin, bounds, press, label, level, onRun, onBack, onClose }: GameWheelProps) {
  const { t } = useTranslation(['game', 'common']);
  const root = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/[^\w-]/g, '');
  const [sel, setSel] = useState<Sel>(null);
  const n = Math.min(items.length, SLOTS);
  // The level before this one, kept while its slots turn out; `before` is what the last render drew.
  const before = useRef({ level, items });
  const [leaving, setLeaving] = useState<{ level: string | undefined; items: readonly (GameWheelItem | null)[] } | null>(null);
  useLayoutEffect(() => {
    if (before.current.level !== level) setLeaving(before.current);
    before.current = { level, items };
  });
  useEffect(() => {
    if (!leaving) return;
    const id = setTimeout(() => setLeaving(null), SWAP_MS);
    return () => clearTimeout(id);
  }, [leaving]);
  // Only a level that replaced another turns in by itself: the first one comes in with the whole wheel.
  const swapped = useRef(false);
  if (leaving) swapped.current = true;
  const box = bounds ?? (typeof window === 'undefined' ? { width: 0, height: 0 } : { width: window.innerWidth, height: window.innerHeight });
  const c = origin ? wheelCentre(origin, box) : null;
  const moved = !!(origin && c && (c.x !== origin.x || c.y !== origin.y));
  // Live values the window listeners read.
  // `left`: the forwarded press has been outside the centre; `released`: its release was taken, or the press was spent;
  // `rest`: the slot the forwarded press last moved onto, `restId` the key of the item there then, and `resting` its timer;
  // `opener`: the slot whose rest opened this level, which neither picks nor rests again until the pointer leaves it;
  // `opening`: that rest has just asked for a level, so the level that follows is the press's own; `level`: the one drawn.
  const live = useRef({
    sel, settled: !moved, left: false, released: false, rest: null as Sel, restId: null as string | null, opener: null as Sel,
    opening: false, level, resting: undefined as ReturnType<typeof setTimeout> | undefined, origin, items, onRun, onBack, onClose,
  });
  live.current = { ...live.current, sel, items, onRun, onBack, onClose, origin };
  /** The forwarded press still on the slot it moved onto, whose item is no longer the one it found there. */
  const turned = (s: Sel) => typeof s === 'number' && s === live.current.rest && itemKey(live.current.items[s]) !== live.current.restId;
  const back = () => {
    clearTimeout(live.current.resting);
    (live.current.onBack ?? live.current.onClose)();
  };

  const run = (i: number) => {
    const it = live.current.items[i];
    if (!it) return;
    if (it.off && !it.offRuns) setSel(i);
    else live.current.onRun(it.id, i);
  };
  const runRef = useRef(run);
  runRef.current = run;

  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  const centreOf = () => {
    const r = root.current?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: 0, y: 0 };
  };
  /** The pointer at `x`, `y` has moved far enough from where the wheel opened, which is off the centre once that moved inward. */
  const settles = (x: number, y: number) => {
    const m = centreOf();
    const o = live.current.origin && c ? { x: m.x + (live.current.origin.x - c.x), y: m.y + (live.current.origin.y - c.y) } : m;
    return Math.hypot(x - o.x, y - o.y) >= SETTLE_PX;
  };
  /** The slot under a point from the centre; an empty slot is none. */
  const slotAt = (dx: number, dy: number): Sel => {
    const s = wheelPick(dx, dy, live.current.items.length);
    return typeof s === 'number' && !live.current.items[s] ? null : s;
  };

  useEffect(() => () => clearTimeout(live.current.resting), []);

  // A new level starts with nothing selected and no rest running. One the held press's rest did not ask for (put back from
  // outside) spends the press: the pointer was aimed at the level before, so its release runs nothing.
  useEffect(() => {
    const l = live.current;
    clearTimeout(l.resting);
    l.rest = null;
    setSel(null);
    if (l.level !== level && !l.opening) l.released = true;
    l.level = level;
    l.opening = false;
  }, [level]);
  // A rest whose ask changed no level leaves nothing for a later one to claim.
  useEffect(() => {
    live.current.opening = false;
  });

  useEffect(() => {
    const l = live.current;
    if (!press || l.released) return;
    const m = centreOf();
    if (!l.settled) l.settled = settles(press.x, press.y);
    // Until it settles the pointer is where the wheel opened: its centre.
    const s: Sel = l.settled ? slotAt(press.x - m.x, press.y - m.y) : 'cancel';
    if (s !== 'cancel') l.left = true;
    if (press.phase === 'move') {
      if (!l.settled) return;
      setSel(s);
      // Only a move onto a slot starts the rest: still on it once its level opened, the pointer opens nothing more.
      if (s === l.rest) return;
      l.rest = s;
      clearTimeout(l.resting);
      const it = typeof s === 'number' ? l.items[s] : undefined;
      l.restId = itemKey(it);
      if (s === l.opener) return;
      l.opener = null;
      if (it?.deeper && !it.off)
        l.resting = setTimeout(() => {
          // The slot turned into another item while the pointer rested (01 turned 结束免打扰): it runs nothing.
          if (turned(s)) return;
          live.current.opener = s;
          live.current.opening = true;
          runRef.current(s as number);
        }, REST_MS);
      return;
    }
    clearTimeout(l.resting);
    l.released = true;
    if ((s !== null && s === l.opener) || turned(s)) return;
    // The slot under the release runs; a short press that never left the centre keeps the wheel; anything else closes.
    if (typeof s === 'number') runRef.current(s);
    else if (press.ms >= TAP_MS || l.left) (s === 'cancel' ? back() : l.onClose());
    // Each forwarded press is new; the rest is read through `live`.
  }, [press]);

  useEffect(() => {
    // Past the shade's edge the pointer is on no slot: a click there closes the wheel. Long slot names reach past EXTENT.
    const pick = (e: PointerEvent): Sel | 'outside' => {
      const m = centreOf();
      const dx = e.clientX - m.x;
      const dy = e.clientY - m.y;
      return Math.hypot(dx, dy) > R.shade ? 'outside' : slotAt(dx, dy);
    };
    const onMove = (e: PointerEvent) => {
      const l = live.current;
      if (!l.settled) {
        if (!settles(e.clientX, e.clientY)) return;
        l.settled = true;
      }
      const s = pick(e);
      setSel(s === 'outside' ? null : s);
    };
    const onDown = (e: PointerEvent) => {
      if (e.button === 2) {
        live.current.onClose();
        return;
      }
      if (e.button !== 0) return;
      const s = pick(e);
      if (s === 'outside') live.current.onClose();
      else if (s === 'cancel') back();
      else if (typeof s === 'number') runRef.current(s);
    };
    const noMenu = (e: Event) => e.preventDefault();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('contextmenu', noMenu);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('contextmenu', noMenu);
    };
    // The listeners read everything else through `live`; the centre only moves with a new origin.
  }, [c?.x, c?.y]);

  /** The next slot that is not empty, `by` 1 clockwise or -1 back, from `s`. */
  const step = (s: Sel, by: 1 | -1): Sel => {
    let i = typeof s === 'number' ? s : by > 0 ? -1 : n;
    for (let k = 0; k < n; k++) {
      i = (i + by + n) % n;
      if (items[i]) return i;
    }
    return s;
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const k = Number(e.key);
    if (e.repeat && (e.key === 'Enter' || (k >= 1 && k <= n))) return;
    if (e.key === 'Escape' || (e.key === 'Backspace' && onBack)) back();
    else if (k >= 1 && k <= n) run(k - 1);
    else if ((e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'Tab') && !e.shiftKey) setSel((s) => step(s, 1));
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) setSel((s) => step(s, -1));
    else if (e.key === 'Enter' && typeof sel === 'number') run(sel);
    else return;
    e.preventDefault();
  };

  const cur = typeof sel === 'number' ? items[sel] : undefined;
  const place: CSSProperties | undefined = c ? { position: 'absolute', left: c.x - HALF, top: c.y - HALF } : undefined;
  return (
    <div ref={root} className={styles.wheel} style={place} data-stub="GameWheel" role="menu" aria-label={label} tabIndex={-1} onKeyDown={onKey}>
      <WheelIn>
        <svg className={styles.svg} viewBox={`0 0 ${WHEEL_BOX} ${WHEEL_BOX}`} width={WHEEL_BOX} height={WHEEL_BOX} aria-hidden="true">
          <defs>
            {/* Even under the disc, then easing out to nothing past the names: no edge to see. */}
            <radialGradient id={`${uid}s`}>
              {SHADE.map(([o, a]) => (
                <stop key={o} offset={o} stopColor="black" stopOpacity={a} />
              ))}
            </radialGradient>
          </defs>
          <g transform={`translate(${HALF} ${HALF})`}>
            <circle r={R.shade} fill={`url(#${uid}s)`} />
            {/* The ring without the game's sprites: the outer line with its gap at the top right, a short second line beside it. */}
            <path d={arc(R.line, -Math.PI / 2 + 0.52, (3 * Math.PI) / 2 + 0.12)} className={styles.line} data-g="mainCycle" />
            <path d={arc(R.line + 6, -1.05, -0.62)} className={styles.lineThin} />
            {typeof sel === 'number' && (
              <path
                key={sel}
                d={`M${pt(R.arrow + 7, ang(sel))}L${pt(R.arrow - 7, ang(sel) - 0.07)}L${pt(R.arrow - 7, ang(sel) + 0.07)}Z`}
                className={`${styles.arrow} ${styles.selIn}`}
              />
            )}
            <circle r={R.cancel} className={styles.cancel} data-on={sel === 'cancel' || undefined} />
            {sel === 'cancel' && <circle r={R.cancelRing} className={styles.cancelRing} />}
          </g>
        </svg>
        <div className={styles.rings} data-g="mainCycle" aria-hidden="true">
          <i className={styles.ringOut} />
          <i className={styles.ringIn} />
        </div>
        {typeof sel === 'number' && <i key={sel} className={`${styles.arrowKit} ${styles.selIn}`} style={{ '--a': `${sel * 45}deg` } as CSSProperties} aria-hidden="true" />}
        {leaving && (
          <div key={`out ${leaving.level ?? ''}`} className={styles.slots} data-turn="out" aria-hidden="true">
            {leaving.items.slice(0, SLOTS).map((it, i) => (it ? <WheelSlot key={i} item={it} index={i} sel={false} gone /> : null))}
          </div>
        )}
        <div key={level ?? ''} className={styles.slots} data-turn={swapped.current ? 'in' : undefined}>
          {items.slice(0, n).map((it, i) => (it ? <WheelSlot key={i} item={it} index={i} sel={sel === i} /> : null))}
        </div>
        <div className={styles.center} aria-live="polite" data-g="center">
          <div className={styles.en} aria-hidden="true">
            {sel === 'cancel' ? (onBack ? 'BACK' : 'CANCEL') : cur ? `0${(sel as number) + 1}` : center.en}
          </div>
          <div className={styles.title}>{sel === 'cancel' ? (onBack ? t('common:actions.back') : t('common:actions.cancel')) : cur ? cur.label : center.name}</div>
          <div className={styles.rule} aria-hidden="true" />
          <div className={styles.desc} data-bad={cur?.off ? '' : undefined}>
            {sel === 'cancel' ? (onBack ? '' : t('wheel.cancelHint')) : cur ? (cur.off ?? cur.desc ?? '') : center.desc}
          </div>
        </div>
      </WheelIn>
      <div className={styles.help} aria-hidden="true">
        <kbd>1</kbd>–<kbd>{n}</kbd> {t('wheel.run')} │ <kbd>←</kbd>
        <kbd>→</kbd> {t('wheel.select')} │ <kbd>Esc</kbd> {onBack ? t('common:actions.back') : t('common:actions.close')}
      </div>
    </div>
  );
}

/** The wheel's content, with the whole quickmenuIn as it opens, started before the first paint so the wheel does not
 *  show at rest first: the content turns in from 40° and grows from .9 with a flicker, the line ring lights up, and the
 *  centre lifts. */
function WheelIn({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const clip = useGameClip(gameClips.quickmenuIn, ref);
  useLayoutEffect(() => {
    void clip.play();
  }, [clip]);
  return (
    <div ref={ref} className={styles.content} data-g="content">
      {children}
    </div>
  );
}

/** One slot: the icon on the outer ring, its name under it, its number small. `gone`: a slot of the level turning out,
 *  drawn only. */
function WheelSlot({ item: it, index: i, sel, gone }: { item: GameWheelItem; index: number; sel: boolean; gone?: boolean }) {
  return (
    <span
      className={styles.slot}
      role={gone ? undefined : 'menuitem'}
      aria-disabled={!gone && it.off ? true : undefined}
      aria-label={gone ? undefined : `${i + 1} ${it.label}${it.count ? ` ${it.count}` : ''}`}
      data-sel={sel || undefined}
      data-off={it.off ? '' : undefined}
      data-on={it.on || undefined}
      style={{
        left: HALF + R.icon * Math.cos(ang(i)),
        top: HALF + R.icon * Math.sin(ang(i)),
        '--from': `${(-R.icon * Math.cos(ang(i))).toFixed(1)}px ${(-R.icon * Math.sin(ang(i))).toFixed(1)}px`,
        '--k': i,
      } as CSSProperties}
    >
      <span className={styles.icon} aria-hidden="true">
        <Icon name={it.icon} size={32} />
      </span>
      <span className={styles.name} aria-hidden="true">
        {it.label}
      </span>
      <span className={styles.no} aria-hidden="true">{`0${i + 1}`}</span>
      {it.count ? (
        <span className={styles.badge} aria-hidden="true">
          {it.count}
        </span>
      ) : null}
    </span>
  );
}
