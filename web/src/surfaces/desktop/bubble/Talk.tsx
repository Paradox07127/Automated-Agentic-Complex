import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../../design/gameClips.generated';
import type { NavTarget } from '../../../shell/nav';
import { actionHint, usePluginTableRead } from '../../../shell/pluginTable';
import { playOnce } from '../../../ui/fx/motion';
import { useGameClip } from '../../../ui/fx/useGameClip';
import { Btn } from '../../../ui/Btn';
import { Icon } from '../../../ui/Icon';
import { CommFace, CommPlate, CommRule, CommTitle, CommWave } from '../../../ui/game';
import { isLive, type Bar } from '../comm/commReducer';
import { Acts, CloseAct, StopAct, type ActsProps } from './Acts';
import { hasSpeech, Speech } from './Speech';
import { TimerLine } from './TimerLine';
import type { CollapseTimer } from './useCollapse';
import { rowId, type HerRow, type TalkRow } from './useTalkLog';
import bubble from './Bubble.module.css';
import styles from './Talk.module.css';

/** The bubble's corner radius and its tail: 16 wide at the base, 12 out; beside her it leaves 20 below the card's top. */
const R = 16;
const TAIL_W = 16;
const TAIL_H = 12;
const TAIL_TOP = 20;
/** The window's corner radius. */
const WINDOW_R = 10;
/** With her last line ended, nothing typed or recording and no pointer on it, the open input closes after this long. */
const IDLE_MS = 30_000;
/** The bubble grows into the window on the game panel's own easing. */
const GROW: KeyframeAnimationOptions = { duration: 320, easing: 'cubic-bezier(0.333, 0, 0, 1)' };
/** What the window draws past its box: the shadow and the line marks. */
const OUTSET = 28;

/** A line that reads better wide: a table, code, a formula about as long as the bubble is wide, or more than about ten lines of the
 *  window (a wide character counts two). */
export const isLong = (text: string) =>
  text.replace(/[^\0-\u02ff]/g, 'xx').length > 320 || /\n\s*\|/.test(text) || text.includes('```') || /\$\$[^$]{60,}\$\$|\\\[[^]{60,}?\\\]/.test(text);

export interface TalkProps {
  /** bubble: what she says now, beside her head; window: the talk; capsule: the input alone, before anything is said. */
  size: 'bubble' | 'window' | 'capsule';
  wide: boolean;
  /** The side of her the panel is on: the card keeps to the edge that faces her. */
  side: string | undefined;
  /** The edge the bubble's tail leaves from, toward her head; none while she is not there to point at. */
  tail: 'left' | 'right' | 'top' | 'bottom' | null;
  /** The bubble's width: a one-row text's own, else 320. */
  width: number;
  name: string;
  head: string | null;
  /** The talk, oldest first; the bubble shows `current` alone. */
  rows: readonly TalkRow[];
  /** The id of what she says now. */
  current: string | null;
  /** The thought she has now, whose row carries its offer. */
  thought: Bar | null;
  /** `current` has more than the bubble holds. */
  onOverflow: () => void;
  go: (to: NavTarget) => void;
  /** 重试 of a failed line of hers; undefined hides it. */
  retryOf: (bar: Bar) => (() => void) | undefined;
  /** That turn in the main window's 对话. */
  onRead: (turn: string) => void;
  /** 回复, the votes and 停止; without `onReply` 停止 alone. */
  onReply: (() => void) | null;
  vote: ActsProps['vote'];
  onStop: (() => void) | null;
  onClose: (() => void) | null;
  /** Files let go anywhere on it. */
  onFiles: (files: File[]) => void;
  /** The input row, in place of 回复 and the votes. */
  input: ReactNode;
  timer: CollapseTimer | null;
  /** Her voice plays: the time line waits. */
  speaking: boolean;
  /** Her voice says `current`, from before its first sound to after its last: the bubble has its bars, which move while it plays. */
  voiced: boolean;
  /** The picture URL for a sticker name when it should show (respecting fanStickers). */
  stickerOf: (name: string | null | undefined) => string | undefined;
  /** The pointer is on it, by the mouse or native's pointer: the bubble's actions show, ✕ last among them. */
  hovered: boolean;
  /** The desktop is blurred under the window's glass. */
  blur: boolean;
  /** Notices and errors under what is said. */
  notes: ReactNode;
}

/** The log keeps to its newest row unless scrolled up; scrolled, its top fades. */
function usePinned(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [faded, setFaded] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    setFaded(el.scrollTop > 0);
  }, [dep]);
  const onScroll = () => {
    const el = ref.current!;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    setFaded(el.scrollTop > 0);
  };
  return { ref, faded, onScroll };
}

/** One row: her avatar at the left of the first of a run of hers, the user's at the right. A row new to the window comes in
 *  as the game's does; the one the bubble already said stays as it is. */
function Line({ row, size, first, live, name, head, sticker, children }: { row: TalkRow; size: TalkProps['size']; first: boolean; live: boolean; name: string; head: string | null; sticker?: string | undefined; children?: ReactNode }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins', 'chat']);
  const ref = useRef<HTMLDivElement>(null);
  const [enters] = useState(size === 'window');
  useGameClip(gameClips.snsCellIn, ref, { autoplay: enters });
  const her = row.kind === 'her';
  const win = size === 'window';
  return (
    <div ref={ref} className={styles.row} data-who={row.kind} data-first={first || undefined} data-live={live || undefined} data-g="cell">
      {win && first && (her ? <CommFace head={head} name={name} /> : <CommFace />)}
      {children != null && (
        <div className={styles.say} data-say="" data-selectable={win && her ? '' : undefined} data-g="cellBody">
          {!her && <span className={bubble.sr}>{t('bubble.you')}</span>}
          {children}
        </div>
      )}
      {sticker && <img className={styles.sticker} data-sticker="" src={sticker} alt={t('chat:message.sticker', { name })} draggable={false} />}
    </div>
  );
}

/**
 * What she says beside her head, in one element for its whole life. A short line is the game's headlabel bubble: one path
 * draws the rounded card and its tail toward her head, with the actions on hover under it and its time as a
 * lap of colour round that path; the whole card drags the panel. A passage, a second line or 回复 grows it into the game's side dialogue
 * window: the talk's rows, and 回复 or the input under them.
 */
export function Talk(p: TalkProps) {
  const { size, wide, side, tail, width, name, rows, current, thought, input, hovered } = p;
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const win = size === 'window';
  const shown = size === 'bubble' ? rows.filter((r) => rowId(r) === current) : rows;
  const failed = size === 'bubble' && shown.some((r) => r.kind === 'her' && r.bar.phase === 'error');
  const talking = rows.some((r) => r.kind === 'her' && isLive(r.bar));
  const { table: plugins } = usePluginTableRead(rows.some((r) => r.kind === 'her' && r.bar.plugin));
  const ref = useRef<HTMLElement>(null);
  const log = usePinned(shown.map(rowId).join() + shown.map((r) => (r.kind === 'her' ? r.bar.text.length + r.bar.phase + (r.bar.sticker ?? '') : '')).join());
  const [box, setBox] = useState({ w: 0, h: 0 });
  // Keyboard focus inside shows the bubble's actions too.
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;

  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setBox((s) => (s.w === el.offsetWidth && s.h === el.offsetHeight ? s : { w: el.offsetWidth, h: el.offsetHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Growing, the window opens from the box it had, over the line she is saying, which stays in view all the while.
  const was = useRef<{ size: TalkProps['size']; wide: boolean; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const [w, h] = [el.offsetWidth, el.offsetHeight];
    const from = was.current;
    was.current = { size, wide, w, h };
    const line = el.querySelector<HTMLElement>('[data-live]');
    const anchor = line?.querySelector<HTMLElement>('[data-say], [data-sticker]');
    if (size === 'bubble') {
      const parts = line ? [log.ref.current!.parentElement!, ...line.querySelectorAll(`.${bubble.say}`)] : [];
      if (parts.some((e) => e.scrollHeight > e.clientHeight + 1)) p.onOverflow();
    } else if (from && win && (from.size !== size || from.wide !== wide)) {
      const [frame, said] = [el.getBoundingClientRect(), anchor?.getBoundingClientRect()];
      const [dx, dy] = [Math.max(0, w - from.w), Math.max(0, h - from.h)];
      const left = side === 'left' ? dx : side === 'above' || side === 'below' ? dx / 2 : 0;
      const top = side === 'above' ? dy : 0;
      const inset = [top, dx - left, dy - top, left];
      if (said) {
        const over = [said.top - frame.top, frame.right - said.right, frame.bottom - said.bottom, said.left - frame.left];
        over.forEach((v, i) => (inset[i] = Math.min(inset[i]!, Math.max(0, v - 8))));
      }
      playOnce(el, [{ clipPath: `inset(${inset.map((v) => `${v}px`).join(' ')} round ${R}px)` }, { clipPath: `inset(-${OUTSET}px round ${WINDOW_R}px)` }], GROW);
    }
  });

  // Typing restarts the idle time without a render.
  const restart = useRef(() => {});
  const close = useRef(p.onClose);
  close.current = p.onClose;
  const idles = input != null && !talking && !hovered;
  useEffect(() => {
    if (!idles) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    restart.current = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // A card beside it is being written on: closing gives the keyboard to another app.
        const beside = document.hasFocus() && document.activeElement instanceof HTMLTextAreaElement && !ref.current?.contains(document.activeElement);
        const busy = beside || ref.current?.querySelector('textarea')?.value || ref.current?.querySelector('[data-icon="mic"][aria-pressed="true"]');
        if (!busy) close.current?.();
      }, IDLE_MS);
    };
    restart.current();
    return () => {
      restart.current = () => {};
      clearTimeout(timer);
    };
  }, [idles, rows.map(rowId).join()]);

  // Inset half a pixel so the 1 px stroke falls inside the card.
  const l = 0.5, top = 0.5, r = box.w - 0.5, b = box.h - 0.5, cx = box.w / 2, k = R - 0.5;
  const ty = TAIL_TOP + TAIL_W / 2;
  const d = size === 'bubble' && box.w > 0 && [
    `M${l + k} ${top}`,
    tail === 'top' && `L${cx - TAIL_W / 2} ${top}L${cx} ${top - TAIL_H}L${cx + TAIL_W / 2} ${top}`,
    `L${r - k} ${top}A${k} ${k} 0 0 1 ${r} ${top + k}`,
    tail === 'right' && `L${r} ${TAIL_TOP}L${r + TAIL_H} ${ty}L${r} ${TAIL_TOP + TAIL_W}`,
    `L${r} ${b - k}A${k} ${k} 0 0 1 ${r - k} ${b}`,
    tail === 'bottom' && `L${cx + TAIL_W / 2} ${b}L${cx} ${b + TAIL_H}L${cx - TAIL_W / 2} ${b}`,
    `L${l + k} ${b}A${k} ${k} 0 0 1 ${l} ${b - k}`,
    tail === 'left' && `L${l} ${TAIL_TOP + TAIL_W}L${l - TAIL_H} ${ty}L${l} ${TAIL_TOP}`,
    `L${l} ${top + k}A${k} ${k} 0 0 1 ${l + k} ${top}Z`,
  ].filter(Boolean).join('');

  const now = rows.find((row): row is HerRow => row.kind === 'her' && rowId(row) === current);
  const { vote, onStop, onReply, onClose } = p;
  return (
    <section
      ref={ref}
      className={styles.talk}
      style={size === 'bubble' ? { width } : undefined}
      role={input ? 'dialog' : undefined}
      aria-label={input || win ? name : undefined}
      data-talk={size}
      data-g={win ? 'comm' : undefined}
      data-wide={(win && wide) || undefined}
      data-theme={win ? 'dark' : undefined}
      data-region=""
      data-drag={size === 'bubble' ? '' : undefined}
      data-glass={size === 'bubble' ? '' : undefined}
      data-tail={(size === 'bubble' && tail) || undefined}
      data-open={open ? '' : undefined}
      onFocus={() => setFocused(true)}
      onBlur={(e) => setFocused(e.currentTarget.contains(e.relatedTarget))}
      onChange={() => restart.current()}
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        p.onFiles([...e.dataTransfer.files]);
      }}
    >
      {d && (
        <svg className={styles.shape} aria-hidden="true">
          <path d={d} />
        </svg>
      )}
      {win && <CommTitle name={name} speaking={p.speaking} close={onClose && <CloseAct onClose={onClose} />} />}
      {failed && (
        <p className={styles.kind}>
          <Icon name="warn" size={14} />
          {t('common:status.error')}
        </p>
      )}
      <div className={styles.body}>
        {win && <CommPlate blur={p.blur} />}
        <div ref={log.ref} className={styles.log} data-g={win ? 'commWords' : undefined} role="log" data-fade={(win && log.faded) || undefined} onScroll={log.onScroll}>
          {shown.map((row, i) => {
            const id = rowId(row);
            const hint = win && row.kind === 'her' && row.bar.plugin ? actionHint(plugins, row.bar.plugin) : null;
            const thinks = row.kind === 'her' && thought?.id === id;
            const sticker = row.kind === 'her' && !isLive(row.bar) ? p.stickerOf(row.bar.sticker) : undefined;
            const speech = row.kind === 'her' && hasSpeech(row.bar, thinks)
              ? <Speech bar={row.bar} thinks={thinks} go={p.go} retry={p.retryOf(row.bar)} onRead={() => p.onRead(id)} />
              : null;
            return (
              <Fragment key={id}>
                {/* Her answer to a plug-in action: which plug-in and what it read, above her words. */}
                {hint && <p className={styles.plugin}>{hint}</p>}
                <Line row={row} size={size} first={shown[i - 1]?.kind !== row.kind} live={id === current} name={name} head={p.head} sticker={sticker}>
                  {row.kind === 'you' ? row.text : speech}
                </Line>
              </Fragment>
            );
          })}
        </div>
        {size === 'bubble' && p.voiced && <CommWave playing={p.speaking} />}
        <div className={styles.notes}>{p.notes}</div>
        {win && <CommRule />}
        {size !== 'bubble' && (
          <div key={input ? 'input' : 'keys'} className={styles.foot} data-g={win ? 'commKeys' : undefined}>
            {input || (
              <>
                {wide && now?.of === 'line' && (
                  <Btn size="sm" variant="secondary" icon="g-chat" onClick={() => p.onRead(now.bar.id)}>
                    {t('bubble.openInChat')}
                  </Btn>
                )}
                {onReply && <Acts win onReply={onReply} vote={vote} onStop={onStop} />}
              </>
            )}
          </div>
        )}
      </div>
      {d && !p.speaking && p.timer && <TimerLine timer={p.timer} d={d} />}
      {/* Shown, the row with its gap to the card is one region, so the pointer crosses into it without leaving the panel. */}
      {size === 'bubble' && (onReply || onStop) && (
        <div className={styles.acts} data-region={open ? '' : undefined}>
          {onReply ? <Acts onReply={onReply} vote={vote} onStop={onStop} onClose={onClose} /> : <StopAct onStop={onStop!} />}
        </div>
      )}
    </section>
  );
}
