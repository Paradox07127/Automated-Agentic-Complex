import { useEffect, useEffectEvent, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DANCE_LOOPS, type DanceLoop, type DancesChange, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { MARKS_MAX, SPEED_MAX, SPEED_MIN, type DanceMark, type PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type MmdDetail, type MmdEntry, type PreviewPosition } from '../../bridge';
import { minSec } from '../../domain/time';
import { FINE_S, PlayKey, STEP_S, useActionTransport, useSeekBar } from '../../features/character/Transport';
import { SliderKey, useLevel, Volume, type Level } from '../../features/character/Volume';
import { presses } from '../../bridge/platformText';
import { useHotkeyLabels, useHotkeyNames } from '../../shell/hotkeys';
import { toast } from '../../shell/toast';
import { pageKeysOff } from '../../ui/overlay';
import { Btn, ContextMenu, Icon, Menu, Slider, type IconName, type MenuItem } from '../../ui';
import { GameSeg, type GameSegProps } from '../../ui/game';
import { Lanes } from './Lanes';
import { MarkName, Marks } from './Marks';
import { Timer } from './Timer';
import { PART_S, trimmed } from './trim';
import type { Side } from './stageView';
import { useTimeView, type TimeView } from './useTimeView';
import type { Placed } from './useSound';
import { Wave } from './Wave';
import styles from './Deck.module.css';

/** VMD's frame. */
const FRAME_S = 1 / 30;
/** What a handle stopped at PART_S may miss it by in floating point. */
const ROUND_S = 1e-6;
/** The renderers end a part this far before the dance does, at the latest. */
const PART_END_S = 0.1;
/** Reports a seek has not reached yet come within it. */
const SEEK_MS = 400;
/** A mark is on the place she is at within it: half a frame while she stands, and a moment while she dances. */
const ON_MARK_S = { still: FRAME_S / 2 + ROUND_S, moving: 0.15 };
const ONCE: ReadonlySet<string> = new Set(['hk_dance_play', 'hk_dance_previous', 'hk_dance_next', 'hk_dance_part_start', 'hk_dance_part_end', 'hk_dance_mark', 'hk_dance_zoom']);
/** The keys that turn the stage to a side of her; null for the dance's own camera. */
const VIEWS: Record<string, Side | null> = {
  hk_dance_view_front: 'front', hk_dance_view_side: 'side', hk_dance_view_back: 'back', hk_dance_view_top: 'top', hk_dance_view_own: null,
};

/** The part that repeats: from `a` to `b`, null until the user has set its end. */
interface Part { a: number; b: number | null }

const exact = (s: number) => {
  const cs = Math.round(s * 100);
  return `${minSec(Math.floor(cs / 100))}.${String(cs % 100).padStart(2, '0')}`;
};

/** On a 16 grid, in strokes. */
const LOOP_GLYPH: Record<DanceLoop, string> = {
  single: 'M2 8h9M8 5l3 3-3 3M14 4v8',
  off: 'M2 8h11M10 5l3 3-3 3',
  all: 'M3 7V5h9M10 3l2 2-2 2M13 9v2H4M6 13l-2-2 2-2',
  one: 'M2 7V4.500h8M8.500 2.500l2 2-2 2M9 11.500H3M5 9.500l-2 2 2 2M12.200 10l1.300-1v5',
  shuffle: 'M2 4h3l6 8h3M12 10l2 2-2 2M2 12h3l1.500-2M9 6l2-2h3M12 2l2 2-2 2',
};

interface DeckProps {
  entry: MmdEntry;
  detail: MmdDetail | null;
  /** The stage has this dance: the bar follows its playhead unless the desktop plays it. */
  previewing: boolean;
  onPreview: (c: PlayControl) => void;
  /** The desktop plays, or is about to. */
  desk: boolean;
  /** Why the desktop cannot play it. */
  off: string | null;
  loop: DanceLoop;
  onLoop: (loop: DanceLoop) => void;
  speed: number;
  onSpeed: (speed: number) => void;
  volume: Level | null;
  /** Where on the desktop she dances. */
  place: Pick<GameSegProps, 'options' | 'value' | 'onChange'> | null;
  onStep: (by: -1 | 1) => void;
  /** Whether the queue, or on the stage the list, has a dance on either side. */
  sides: DancesState['sides'];
  /** What the user set of this dance, and why it cannot be changed now. */
  placed: Placed;
  onPlaced: (to: Partial<Placed>) => void;
  editOff: string | null;
  /** Null until read. */
  queue: DancesState | null;
  onQueue: (c: DancesChange) => void;
  onView: (view: Side | null) => void;
  /** Told where she is, null while no position is known. */
  here: { current: () => number | null };
  /** The bar is zoomed, and taller. */
  onZoomed: (zoomed: boolean) => void;
  onFind: () => void;
  onPlay: () => void;
  onStop: () => void;
}

/** The player along the page's foot. */
export function Deck({ entry, ...p }: DeckProps) {
  const { t: tr } = useTranslation(['mmd', 'common', 'features']);
  const transport = useActionTransport(toast);
  const id = entry.id;
  const desk = transport.progress?.id === id ? transport.progress : null;
  // The stage preview's last position; one of another dance (the load before, still reporting) is never shown.
  const [pos, setPos] = useState<PreviewPosition | null>(null);
  useEffect(() => {
    if (!p.previewing) return;
    const off = getBridge().avatar.preview.onPosition(setPos);
    return () => {
      off();
      setPos(null);
    };
  }, [p.previewing, id]);
  const stage = !desk && p.previewing && pos?.action === id ? pos : null;
  const total = desk?.durationS ?? stage?.duration ?? entry.durationS ?? 0;
  const now = desk ? { t: desk.tS, paused: desk.paused } : stage ? { t: stage.t, paused: !stage.playing } : null;
  const control = (c: PlayControl) => (desk ? transport.control(c) : p.onPreview(c));
  const source = desk ? 'desk' : stage ? 'stage' : null;
  const aimed = useRef({ at: 0, until: 0, id, source });
  const seek = (at: number) => {
    aimed.current = { at, until: performance.now() + SEEK_MS, id, source };
    seen.current = performance.now();
    follow(at);
    control({ op: 'seek', at });
  };
  const toggle = () => now && control({ op: now.paused ? 'resume' : 'pause' });
  // No position yet: the playhead stays at the start.
  const track = useRef<HTMLDivElement>(null);
  const zoom = useRef<TimeView>({ from: 0, span: total });
  const { t, dragging, bar } = useSeekBar(id, now && now.t, total, seek, toggle, () => zoom.current);
  const { view, zoomed, canZoom, toggle: toggleZoom, follow } = useTimeView(track, id, total, t);
  zoom.current = view;
  const share = (at: number) => (at - view.from) / view.span;
  useEffect(() => p.onZoomed(zoomed), [zoomed]);
  /** Where she is, or where the seek before this one took her. */
  const here = () => (performance.now() < aimed.current.until && aimed.current.id === id && aimed.current.source === source ? aimed.current.at : t);
  /** When her place was last known. */
  const seen = useRef(0);
  useEffect(() => void (seen.current = performance.now()), [t, now?.paused]);
  /** `here` between two reports as well, while she dances. */
  const heard = () => (!now || now.paused || dragging ? here() : clamp(here() + Math.min(0.5, (performance.now() - seen.current) / 1000) * (desk?.rate ?? p.speed), 0, total));
  p.here.current = () => (now ? heard() : null);
  const cuts = entry.hasCamera && entry.useCamera ? p.detail?.camera?.cuts : undefined;
  const frame = (by: -1 | 1) => {
    if (!now) return;
    if (!now.paused) control({ op: 'pause' });
    seek(clamp((Math.round(here() / FRAME_S) + by) * FRAME_S, 0, total));
  };
  const cut = (by: -1 | 1) => {
    if (!now || !cuts) return;
    // Playing, she has gone on a little from the cut a press before took her to.
    const at = here(), slack = now.paused ? FRAME_S / 2 : 0.5;
    const to = by === 1 ? cuts.find((c) => c > at + FRAME_S / 2) : [0, ...cuts].findLast((c) => c < at - slack);
    if (to !== undefined) seek(to);
  };

  const [part, setPart] = useState<Part | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; t: number; mark?: DanceMark } | null>(null);
  const [naming, setNaming] = useState<DanceMark | null>(null);
  const [partOf, setPartOf] = useState(id);
  if (partOf !== id) {
    setPartOf(id);
    setPart(null);
    setMenu(null);
    setNaming(null);
  }
  const put = (next: Part | null) => {
    const [a, b] = [next?.a, next?.b];
    if (a !== undefined && b != null) control({ op: 'loop', part: [a, b] });
    else if (part?.b != null) control({ op: 'loop', part: null });
    setPart(next);
  };
  const setA = (at: number) => put({ a: at, b: part?.b != null && part.b - at > PART_S - ROUND_S ? part.b : null });
  const setB = (end: number) => {
    const a = part?.a ?? 0, b = Math.min(end, total - PART_END_S);
    if (b - a > PART_S - ROUND_S) put({ a, b });
  };
  const nextMark = () => {
    if (part?.b != null) put(null);
    else if (part && here() - part.a >= PART_S) setB(here());
    else setA(here());
  };
  // The desktop, and a stage loaded again, start without it; the desktop may have one of before this page opened.
  useEffect(() => {
    if (desk?.part && part === null) setPart({ a: desk.part[0], b: desk.part[1] });
    else if (source !== null && part?.b != null) control({ op: 'loop', part: [part.a, part.b] });
  }, [source, id]);

  const { trim, marks } = p.placed, editable = p.editOff === null;
  const from = trim?.from ?? 0, to = trim ? Math.min(trim.to, total) : total;
  const setMarks = (next: DanceMark[]) => editable && p.onPlaced({ marks: next });
  const addMark = (at: number) => {
    const t = Math.round(at * 1000) / 1000;
    if (marks.length < MARKS_MAX && !marks.some((m) => m.t === t)) setMarks([...marks, { t, name: '' }].toSorted((x, y) => x.t - y.t));
  };
  const dropMark = (t: number) => setMarks(marks.filter((m) => m.t !== t));
  const mark = () => {
    if (!now) return;
    const at = heard(), away = (m: DanceMark) => Math.abs(m.t - at), nearest = marks.toSorted((x, y) => away(x) - away(y))[0];
    if (nearest && away(nearest) <= (now.paused ? ON_MARK_S.still : ON_MARK_S.moving)) dropMark(nearest.t);
    else addMark(at);
  };
  const items = (m: NonNullable<typeof menu>): MenuItem[] => {
    const off = { disabled: !editable, reason: p.editOff ?? '' };
    const cutTo = (part: { from: number; to: number }) => p.onPlaced({ trim: trimmed(part, total) });
    if (m.mark) {
      return [{ kind: 'item', label: tr('timeline.markRename'), ...off, onSelect: () => setNaming(m.mark!) }, { kind: 'item', label: tr('timeline.markRemove'), danger: true, ...off, onSelect: () => dropMark(m.t) }];
    }
    return [
      { kind: 'item', label: tr('timeline.markAdd'), ...off, disabled: !editable || marks.length >= MARKS_MAX, onSelect: () => addMark(m.t) },
      { kind: 'sep' },
      { kind: 'item', label: tr('timeline.trimFrom'), ...off, disabled: !editable || total - m.t < PART_S, onSelect: () => cutTo({ from: m.t, to: to - m.t < PART_S ? total : to }) },
      { kind: 'item', label: tr('timeline.trimTo'), ...off, disabled: !editable || m.t < PART_S, onSelect: () => cutTo({ from: m.t - from < PART_S ? 0 : from, to: m.t }) },
      ...(trim ? [{ kind: 'item' as const, label: tr('timeline.trimNone'), ...off, onSelect: () => p.onPlaced({ trim: null }) }] : []),
    ];
  };

  const names = useHotkeyNames(), labels = useHotkeyLabels();
  const by = (s: number) => () => now && seek(clamp(here() + s, 0, total));
  const paced = (s: number) => () => p.onSpeed(clamp(Math.round((p.speed + s) * 20) / 20, SPEED_MIN, SPEED_MAX));
  /** What each key of the player does; those of `ONCE` not again while they are held. */
  const acts: Record<string, () => unknown> = {
    hk_dance_play: toggle, hk_dance_previous: () => p.sides.previous && p.onStep(-1), hk_dance_next: () => p.sides.next && p.onStep(1),
    hk_dance_back: by(-STEP_S), hk_dance_ahead: by(STEP_S), hk_dance_fine_back: by(-FINE_S), hk_dance_fine_ahead: by(FINE_S),
    hk_dance_frame_back: () => frame(-1), hk_dance_frame_ahead: () => frame(1), hk_dance_cut_back: () => cut(-1), hk_dance_cut_ahead: () => cut(1),
    hk_dance_start: () => now && seek(from), hk_dance_end: () => now && seek(to), hk_dance_mark: mark, hk_dance_zoom: toggleZoom,
    hk_dance_part_start: () => now && setA(here()), hk_dance_part_end: () => now && setB(here()),
    hk_dance_slower: paced(-0.1), hk_dance_faster: paced(0.1),
    ...Object.fromEntries(Object.entries(VIEWS).map(([k, view]) => [k, () => p.onView(view)])),
  };
  const root = useRef<HTMLElement>(null);
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || pageKeysOff(e) || root.current!.closest('[hidden]')) return;
    const id = Object.keys(acts).find((k) => presses(e, names[k]));
    // Space presses the button in focus itself.
    if (!id || (e.key === ' ' && e.target instanceof Element && e.target.closest('button, a'))) return;
    e.preventDefault();
    if (!e.repeat || !ONCE.has(id)) acts[id]!();
  });
  useEffect(() => {
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const [frames, setFrames] = useState(false);
  const idle = now ? undefined : tr('timeline.notPlaying');
  const shots = cuts != null && cuts.length > 0;
  /** A title with its key. */
  const keyed = (label: string, id: string) => (labels[id] ? `${label} (${labels[id]})` : label);
  const key = (icon: IconName, label: string, id: string, off: boolean, onClick: (shift: boolean) => void, more?: string | false) => (
    <button type="button" className={styles.key} data-small={icon.startsWith('chev') || undefined} aria-label={label} title={more ? `${keyed(label, id)}\n${more}` : keyed(label, id)} disabled={off} onClick={(e) => onClick(e.shiftKey)}>
      <Icon name={icon} size={icon.startsWith('chev') ? 24 : 20} />
    </button>
  );
  return (
    <section ref={root} className={styles.deck} data-theme="dark" aria-label={tr('deck.aria')} data-source={desk ? 'desktop' : 'preview'} data-zoomed={zoomed || undefined}>
      <div className={styles.layer}>
        <div
          ref={track}
          className={styles.track}
          role="slider"
          tabIndex={now ? 0 : -1}
          aria-label={tr('timeline.progress')}
          aria-disabled={!now || undefined}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={Math.floor(t + 1e-6)}
          aria-valuetext={`${minSec(t)} / ${minSec(total)}`}
          title={idle}
          data-transport-bar=""
          data-seek={now ? '' : undefined}
          {...bar}
          onKeyDown={undefined}
          onContextMenu={(e) => {
            if (total <= 0) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: e.clientX, y: e.clientY, t: view.from + clamp((e.clientX - r.left) / r.width, 0, 1) * view.span });
          }}
        >
          {zoomed && <Lanes view={view} total={total} lanes={p.detail?.lanes} />}
          <Wave t={t} rate={!now || now.paused || dragging ? 0 : desk?.rate ?? p.speed} total={total} view={view} loudness={p.detail?.lanes.loudness ?? null} />
          {cuts && total > 0 && (
            <span className={styles.cuts} data-cuts={cuts.length} aria-hidden="true">
              {cuts.map((c) => <i key={c} style={{ left: `${share(c) * 100}%` }} />)}
            </span>
          )}
          {trim && total > 0 && [[0, from], [to, total]].map(([a, b], i) => b! > a! && <i key={i} className={styles.left} style={{ left: `${share(a!) * 100}%`, width: `${((b! - a!) / view.span) * 100}%` }} aria-hidden="true" />)}
          {part && total > 0 && <PartMarks part={part} total={total} view={view} onA={setA} onB={setB} />}
          {total > 0 && <Marks marks={marks} view={view} off={idle} onGo={seek} onMenu={(m, at) => setMenu({ ...at, t: m.t, mark: m })} />}
          <i className={styles.head} aria-hidden="true" />
        </div>
      </div>
      <div className={styles.about}>
        <div className={styles.line}>
          <button type="button" className={styles.name} title={`${entry.title}\n${tr('deck.find')}`} onClick={p.onFind}>
            {entry.title}
          </button>
          <button type="button" className={styles.clock} aria-label={tr('timeline.clock')} title={tr(frames ? 'timeline.asTime' : 'timeline.asFrames')} onClick={() => setFrames(!frames)}>
            {frames ? `${Math.round(t / FRAME_S)} / ${Math.round(total / FRAME_S)}` : `${now?.paused && t > 0 ? exact(t) : minSec(t)} / ${minSec(total)}`}
          </button>
        </div>
        <div className={styles.modes}>
          <span className={styles.loop}>
            <svg className={styles.glyph} viewBox="0 0 16 16" aria-hidden="true"><path d={LOOP_GLYPH[p.loop]} /></svg>
            <Menu
              label={tr('deck.loop')}
              trigger={{ className: styles.chip!, text: tr(`deck.loops.${p.loop}`), listLabel: tr('deck.loop') }}
              items={DANCE_LOOPS.map((loop) => ({ kind: 'item', label: tr(`deck.loops.${loop}`), radio: true, checked: loop === p.loop, onSelect: () => p.onLoop(loop) }))}
            />
          </span>
          <SliderKey slider={{ label: tr('deck.speed'), min: SPEED_MIN, max: SPEED_MAX, step: 0.05, defaultValue: 1, unit: '×', value: p.speed, onChange: p.onSpeed }}>
            {({ expanded, ...on }) => (
              <button type="button" className={styles.chip} aria-expanded={expanded} title={tr('deck.speed')} {...on}>
                {`${p.speed}×`}
              </button>
            )}
          </SliderKey>
          {p.volume && <Loud {...p.volume} />}
          {p.queue && <Timer state={p.queue} onChange={p.onQueue} />}
          <button type="button" className={styles.chip} aria-label={tr('timeline.zoom')} aria-pressed={zoomed} title={keyed(tr(zoomed ? 'timeline.whole' : 'timeline.zoom'), 'hk_dance_zoom')} disabled={!zoomed && !canZoom} onClick={toggleZoom}>
            <svg className={styles.stretch} viewBox="0 0 16 16" aria-hidden="true"><path d="M1.500 8h13M4.500 5l-3 3 3 3M11.500 5l3 3-3 3M8 4v8" /></svg>
          </button>
        </div>
      </div>
      <div className={styles.keys}>
        <button
          type="button"
          className={styles.ab}
          data-set={part ? (part.b === null ? 'a' : 'ab') : undefined}
          aria-label={tr('timeline.part')}
          aria-pressed={part?.b != null}
          title={part ? (part.b === null ? keyed(tr('timeline.partEnd'), 'hk_dance_part_end') : tr('timeline.partClear')) : [keyed(tr('timeline.partStart'), 'hk_dance_part_start'), idle].filter(Boolean).join('\n')}
          disabled={!now}
          onClick={nextMark}
        >
          <span>A</span>
          <span>B</span>
        </button>
        {key('prev', tr('deck.previous'), 'hk_dance_previous', !p.sides.previous, () => p.onStep(-1))}
        {key('chevl', tr('timeline.frameBefore'), 'hk_dance_frame_back', !now, (shift) => (shift ? cut : frame)(-1), idle ?? (shots && keyed(tr('timeline.cutBefore'), 'hk_dance_cut_back')))}
        <span className={styles.go}>
          <PlayKey paused={now?.paused ?? true} disabled={!now} title={idle} onToggle={toggle} />
        </span>
        {key('chev', tr('timeline.frameAfter'), 'hk_dance_frame_ahead', !now, (shift) => (shift ? cut : frame)(1), idle ?? (shots && keyed(tr('timeline.cutAfter'), 'hk_dance_cut_ahead')))}
        {key('next', tr('deck.next'), 'hk_dance_next', !p.sides.next, () => p.onStep(1))}
      </div>
      <div className={styles.desk}>
        {p.place && (
          <span className={styles.place}>
            <GameSeg width="auto" label={tr('page.danceTrack')} {...p.place} />
          </span>
        )}
        {p.desk ? (
          <Btn variant="secondary" size="sm" onClick={p.onStop}>
            {tr('page.stopDesk')}
          </Btn>
        ) : (
          <Btn variant="primary" size="sm" tip={tr('page.danceOnly')} disabled={p.off != null} disabledReason={p.off ?? ''} onClick={p.onPlay}>
            {tr('page.playDesk')}
          </Btn>
        )}
      </div>
      <ContextMenu theme="dark" label={menu?.mark?.name || tr('timeline.progress')} at={menu} items={menu ? items(menu) : []} onClose={() => setMenu(null)} />
      {naming && (
        <MarkName mark={naming} onClose={() => setNaming(null)} onName={(name) => {
            setNaming(null);
            setMarks(marks.map((m) => (m.t === naming.t ? { ...m, name } : m)));
          }}
        />
      )}
    </section>
  );
}

/** The music's level: its slider in the row, or behind its key where the row has no room. */
function Loud(level: Level) {
  const { t } = useTranslation('features');
  const { shown, set } = useLevel(level);
  return (
    <>
      <span className={styles.level}>
        <Icon name={shown === 0 ? 'muted' : 'sound'} size={16} />
        <Slider label={t('character.transport.volume')} min={0} max={100} unit="%" value={Math.round(shown * 100)} onChange={(v) => void set(v / 100)} />
      </span>
      <span className={styles.levelKey}>
        <Volume value={shown} onChange={set} />
      </span>
    </>
  );
}

/** The part over the bar, with a handle at each end to drag. */
function PartMarks({ part, total, view, onA, onB }: { part: Part; total: number; view: TimeView; onA: (at: number) => void; onB: (at: number) => void }) {
  const [drag, setDrag] = useState<{ end: 'a' | 'b'; at: number } | null>(null);
  const a = drag?.end === 'a' ? drag.at : part.a;
  const b = drag?.end === 'b' ? drag.at : part.b;
  const share = (at: number) => (at - view.from) / view.span;
  const handle = (end: 'a' | 'b', at: number) => {
    // One held stays while the view moves from under it: it has the pointer.
    if (drag?.end !== end && (share(at) < 0 || share(at) > 1)) return null;
    const read = (e: PointerEvent<HTMLElement>) => {
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      const to = view.from + clamp((e.clientX - r.left) / r.width, 0, 1) * view.span;
      return end === 'a' ? Math.min(to, (b ?? total) - PART_S) : Math.max(to, a + PART_S);
    };
    return (
      <i
        className={styles.handle}
        data-end={end}
        style={{ '--f': clamp(share(at), 0, 1) } as CSSProperties}
        aria-hidden="true"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag({ end, at });
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (drag) setDrag({ end, at: read(e) });
        }}
        onPointerUp={(e) => {
          e.stopPropagation();
          if (!drag) return;
          setDrag(null);
          (end === 'a' ? onA : onB)(read(e));
        }}
        onPointerCancel={() => setDrag(null)}
      >
        {end.toUpperCase()}
      </i>
    );
  };
  return (
    <>
      {b !== null && <i className={styles.part} style={{ left: `${share(a) * 100}%`, width: `${((b - a) / view.span) * 100}%` }} aria-hidden="true" />}
      {handle('a', a)}
      {b !== null && handle('b', b)}
    </>
  );
}
