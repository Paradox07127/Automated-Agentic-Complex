import { minSec } from '../../domain/time';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type ActionProgress, type MmdDetail, type MmdEntry, type PreviewPosition } from '../../bridge';
import { PlayKey, useSeekBar } from '../../features/character/Transport';
import { Volume } from '../../features/character/Volume';
import { IconBtn } from '../../ui';
import styles from './Timeline.module.css';

/** VMD's frame. */
const FRAME_S = 1 / 30;
/** The shortest part the renderers repeat. */
const PART_S = 0.2;
/** Reports a seek has not reached yet come within it. */
const SEEK_MS = 400;

/** The part that repeats: from `a` to `b`, null until the user has set its end. */
interface Part { a: number; b: number | null }

const exact = (s: number) => {
  const cs = Math.round(s * 100);
  return `${minSec(Math.floor(cs / 100))}.${String(cs % 100).padStart(2, '0')}`;
};

interface TimelineProps {
  entry: MmdEntry;
  detail: MmdDetail | null;
  /** The desktop's report while it plays this dance. */
  desk: ActionProgress | null;
  onControl: (c: PlayControl) => void;
  /** The stage preview shows this dance: the timeline follows its playhead. */
  previewing: boolean;
  onPreview: (c: PlayControl) => void;
  volume: { value: number; onChange: (v: number) => Promise<unknown> } | null;
}

export function Timeline(p: TimelineProps) {
  const { t: tr } = useTranslation(['mmd', 'common', 'features']);
  const desk = p.desk;
  // The stage preview's last position; one of another dance (the load before, still reporting) is never shown.
  const [pos, setPos] = useState<PreviewPosition | null>(null);
  const id = p.entry.id;
  useEffect(() => {
    if (!p.previewing) return;
    const off = getBridge().avatar.preview.onPosition(setPos);
    return () => {
      off();
      setPos(null);
    };
  }, [p.previewing, id]);
  const stage = !desk && p.previewing && pos?.action === id ? pos : null;
  const total = desk?.durationS ?? stage?.duration ?? p.entry.durationS;
  const now = desk ? { t: desk.tS, paused: desk.paused } : stage ? { t: stage.t, paused: !stage.playing } : null;
  const control = (c: PlayControl) => (desk ? p.onControl(c) : p.onPreview(c));
  const aimed = useRef({ at: 0, until: 0 });
  const seek = (at: number) => {
    aimed.current = { at, until: performance.now() + SEEK_MS };
    control({ op: 'seek', at });
  };
  const toggle = () => now && control({ op: now.paused ? 'resume' : 'pause' });
  // No position yet: the playhead stays at the start.
  const { t, bar } = useSeekBar(now && now.t, total, seek, toggle);
  /** Where she is, or where the seek before this one took her. */
  const here = () => (performance.now() < aimed.current.until ? aimed.current.at : t);
  const cuts = p.detail?.camera?.cuts;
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
  const [partOf, setPartOf] = useState(id);
  if (partOf !== id) {
    setPartOf(id);
    setPart(null);
  }
  const put = (next: Part | null) => {
    const [a, b] = [next?.a, next?.b];
    if (a !== undefined && b != null) control({ op: 'loop', part: [a, b] });
    else if (part?.b != null) control({ op: 'loop', part: null });
    setPart(next);
  };
  const setA = (at: number) => put({ a: at, b: part?.b != null && part.b - at >= PART_S ? part.b : null });
  const setB = (at: number) => at - (part?.a ?? 0) >= PART_S && put({ a: part?.a ?? 0, b: at });
  const nextMark = () => {
    if (part?.b != null) put(null);
    else if (part && here() - part.a >= PART_S) setB(here());
    else setA(here());
  };
  // The desktop, and a stage loaded again, start without it.
  const source = desk ? 'desk' : stage ? 'stage' : null;
  useEffect(() => {
    if (source !== null && part?.b != null) control({ op: 'loop', part: [part.a, part.b] });
  }, [source]);

  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (!now || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.target instanceof HTMLInputElement) return;
    if (e.key === ',' || e.key === '.') frame(e.key === ',' ? -1 : 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') cut(e.key === 'ArrowUp' ? -1 : 1);
    else if (e.key === '[') setA(here());
    else if (e.key === ']') setB(here());
    // From a key of the top line; the track has taken its own.
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') return bar.onKeyDown?.(e as KeyboardEvent<HTMLDivElement>);
    else return;
    e.preventDefault();
  };
  const step = (icon: 'prev' | 'chevl' | 'chev' | 'next', label: string, onClick: () => void) => (
    <IconBtn size="sm" icon={icon} label={label} disabled={!now} onClick={onClick} />
  );
  const f = total > 0 ? t / total : 0;
  const lanes = p.detail?.lanes;
  // The lanes' slices span the entry's duration; the playhead spans `total`, which the player may report longer or shorter.
  const share = total > 0 ? Math.min(1, p.entry.durationS / total) : 1;
  return (
    <section className={styles.tl} aria-label={tr('timeline.aria')} data-source={desk ? 'desktop' : 'preview'} onKeyDown={onKey}>
      <div className={styles.ctl}>
        <PlayKey paused={now?.paused ?? true} disabled={!now} title={now ? undefined : tr('timeline.notPlaying')} onToggle={toggle} />
        <b className={styles.name} title={p.entry.title}>
          {p.entry.title}
        </b>
        <span className={styles.tools}>
          <span className={styles.steps}>
            {cuts && cuts.length > 0 && step('prev', tr('timeline.cutBefore'), () => cut(-1))}
            {step('chevl', tr('timeline.frameBefore'), () => frame(-1))}
            {step('chev', tr('timeline.frameAfter'), () => frame(1))}
            {cuts && cuts.length > 0 && step('next', tr('timeline.cutAfter'), () => cut(1))}
          </span>
          <button
            type="button"
            className={styles.ab}
            data-set={part ? (part.b === null ? 'a' : 'ab') : undefined}
            aria-label={tr('timeline.part')}
            aria-pressed={part?.b != null}
            title={tr(part ? (part.b === null ? 'timeline.partEnd' : 'timeline.partClear') : 'timeline.partStart')}
            disabled={!now}
            onClick={nextMark}
          >
            <span>A</span>
            <span>B</span>
          </button>
          {p.volume && p.entry.hasBgm && <Volume {...p.volume} />}
        </span>
        <span className={styles.clock} aria-label={tr('timeline.clock')}>
          {`${now?.paused && t > 0 ? exact(t) : minSec(t)} / ${minSec(total)}`}
        </span>
      </div>
      <div className={styles.lanes}>
        <Lane row={1} label={tr('timeline.body')} lane="body" name={tr('timeline.body')}>
          <i className={styles.body} style={{ width: `${share * 100}%` }} />
        </Lane>
        <Lane row={2} label={tr('library.camera')} lane="cam" name={tr('timeline.cuts')}>
          {cuts && total > 0 && <Cuts cuts={cuts} total={total} />}
        </Lane>
        <Lane row={3} label={tr('library.music')} lane="bgm" name={tr('library.music')}>
          {lanes?.loudness && <Bars values={lanes.loudness} share={share} />}
        </Lane>
        <div
          className={styles.track}
          role="slider"
          tabIndex={now ? 0 : -1}
          aria-label={tr('timeline.progress')}
          aria-disabled={!now || undefined}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={Math.floor(t + 1e-6)}
          aria-valuetext={`${minSec(t)} / ${minSec(total)}`}
          title={now ? undefined : tr('timeline.notPlaying')}
          data-transport-bar=""
          data-seek={now ? '' : undefined}
          {...bar}
        >
          {part && total > 0 && <PartMarks part={part} total={total} onA={setA} onB={setB} />}
          <i className={styles.head} style={{ '--f': f } as CSSProperties} aria-hidden="true" />
        </div>
      </div>
    </section>
  );
}

/** The part over the lanes, with a handle at each end to drag. */
function PartMarks({ part, total, onA, onB }: { part: Part; total: number; onA: (at: number) => void; onB: (at: number) => void }) {
  const [drag, setDrag] = useState<{ end: 'a' | 'b'; at: number } | null>(null);
  const a = drag?.end === 'a' ? drag.at : part.a;
  const b = drag?.end === 'b' ? drag.at : part.b;
  const handle = (end: 'a' | 'b', at: number) => {
    const read = (e: PointerEvent<HTMLElement>) => {
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      const to = clamp((e.clientX - r.left) / r.width, 0, 1) * total;
      return end === 'a' ? Math.min(to, (b ?? total) - PART_S) : Math.max(to, a + PART_S);
    };
    return (
      <i
        className={styles.handle}
        data-end={end}
        style={{ '--f': at / total } as CSSProperties}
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
      {b !== null && <i className={styles.part} style={{ left: `${(a / total) * 100}%`, width: `${((b - a) / total) * 100}%` }} aria-hidden="true" />}
      {handle('a', a)}
      {b !== null && handle('b', b)}
    </>
  );
}

/** `row`: its row of the grid; the seek surface over every row takes the lanes' column, so nothing there places itself. */
function Lane({ row, label, lane, name, children }: { row: number; label: string; lane: string; name: string; children?: ReactNode }) {
  return (
    <>
      <span className={styles.lb} style={{ gridRow: row }} aria-hidden="true">
        {label}
      </span>
      <div className={styles.lane} style={{ gridRow: row }} role="img" aria-label={name} data-lane={lane}>
        {children}
      </div>
    </>
  );
}

/** At most this many music bars, so each stays a visible 2 px stripe with a 2 px gap in a 430 px lane. */
const BARS = 108;

function Bars({ values, share }: { values: number[]; share: number }) {
  const { d, n } = useMemo(() => {
    const per = Math.max(1, Math.ceil(values.length / BARS));
    const bars = Array.from({ length: Math.ceil(values.length / per) }, (_, i) => Math.max(...values.slice(i * per, (i + 1) * per)));
    const path = bars
      .map((v, i) => {
        const h = clamp(v, 0, 1) * 50;
        return `M${i} ${50 - h}V${50 + h}h0.5V${50 - h}z`;
      })
      .join('');
    return { d: path, n: bars.length };
  }, [values]);
  return (
    <svg className={styles.svg} style={{ width: `${share * 100}%` }} viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" data-bins={values.length} aria-hidden="true">
      <path className={styles.wave} d={d} />
    </svg>
  );
}

function Cuts({ cuts, total }: { cuts: number[]; total: number }) {
  return (
    <svg className={styles.svg} viewBox="0 0 1000 100" preserveAspectRatio="none" data-cuts={cuts.length} aria-hidden="true">
      {cuts.map((c) => (
        <rect key={c} className={styles.cut} x={(c / total) * 1000 - 2} y={0} width={4} height={100} />
      ))}
    </svg>
  );
}
