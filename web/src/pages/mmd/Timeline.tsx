import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionProgress, type MmdDetail, type MmdEntry, type PreviewControl, type PreviewPosition } from '../../bridge';
import { GameSeg } from '../../ui/game';
import { PlayKey, type TransportOp } from '../../features/character/Transport';
import styles from './Timeline.module.css';

/** ← / → on the timeline. */
const STEP_S = 5;

/** m:ss, seconds cut down (the epsilon keeps 3 s from reading 2). */
function clock(s: number): string {
  const t = Math.floor(Math.max(0, s) + 1e-6);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}


interface TimelineProps {
  entry: MmdEntry;
  detail: MmdDetail | null;
  /** The desktop's report while it plays this dance. */
  desk: ActionProgress | null;
  onControl: (op: TransportOp, at?: number) => void;
  /** The stage preview shows this dance: the timeline follows its playhead. */
  previewing: boolean;
  onPreview: (c: PreviewControl) => void;
  baked: boolean;
  canLoop: boolean;
  loop: boolean;
  onLoop: (loop: boolean) => void;
}

/** 时间线（.cr-tl）：播放键、舞名、时钟、一次 / 循环；身体、镜头切点、音乐三条轨和播放头。桌面在播这支舞时跟着桌面走（`data-source`），否则跟着页内预览走；拖动或 ← → 跳转，播放键或空格暂停和继续。 */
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
  // The play the controls act on: the desktop's, else the stage preview's.
  const now = desk ? { t: desk.tS, paused: desk.paused } : stage ? { t: stage.t, paused: !stage.playing } : null;
  const control = (op: TransportOp, at = 0) => {
    if (desk) return op === 'seek' ? p.onControl(op, at) : p.onControl(op);
    p.onPreview(op === 'seek' ? { op, at } : { op });
  };
  const [drag, setDrag] = useState<number | null>(null);
  const held = useRef(false);
  const track = useRef<HTMLDivElement>(null);
  // No position yet: the playhead stays at the start.
  const t = now ? Math.min(total, Math.max(0, drag ?? now.t)) : 0;
  const f = total > 0 ? t / total : 0;
  const at = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    return r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * total : 0;
  };
  const toggle = () => now && control(now.paused ? 'resume' : 'pause');
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (!now || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    held.current = true;
    setDrag(at(e.clientX));
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (held.current) setDrag(at(e.clientX));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (!held.current) return;
    held.current = false;
    setDrag(null);
    control('seek', at(e.clientX));
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!now) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') control('seek', Math.min(total, Math.max(0, now.t + (e.key === 'ArrowLeft' ? -STEP_S : STEP_S))));
    else if (e.key === ' ') toggle();
    else return;
    e.preventDefault();
  };
  const lanes = p.detail?.lanes;
  // The lanes' slices span the entry's duration; the playhead spans `total`, which the player may report longer or shorter.
  const share = total > 0 ? Math.min(1, p.entry.durationS / total) : 1;
  const cuts = p.detail?.camera?.cuts;
  return (
    <section className={styles.tl} aria-label={tr('timeline.aria')} data-source={desk ? 'desktop' : 'preview'}>
      <div className={styles.ctl}>
        <PlayKey paused={now?.paused ?? true} disabled={!now} title={now ? undefined : tr('timeline.notPlaying')} onToggle={toggle} />
        <b className={styles.name} title={p.entry.title}>
          {p.entry.title}
        </b>
        <span className={styles.clock} aria-label={tr('timeline.clock')}>
          {`${clock(t)} / ${clock(total)}`}
        </span>
        {p.baked && (
          <span className={styles.mode}>
            <GameSeg size="xs" width={100} label={tr(p.canLoop ? 'timeline.playback' : 'timeline.stagePlayback')} value={p.loop ? 'loop' : 'once'} options={[{ value: 'once', label: tr('timeline.once') }, { value: 'loop', label: tr('timeline.loop') }]} onChange={(v) => p.onLoop(v === 'loop')} />
          </span>
        )}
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
          ref={track}
          className={styles.track}
          role="slider"
          tabIndex={now ? 0 : -1}
          aria-label={tr('timeline.progress')}
          aria-disabled={!now || undefined}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={Math.floor(t + 1e-6)}
          aria-valuetext={`${clock(t)} / ${clock(total)}`}
          title={now ? undefined : tr('timeline.notPlaying')}
          data-transport-bar=""
          data-seek={now ? '' : undefined}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={() => {
            held.current = false;
            setDrag(null);
          }}
          onKeyDown={key}
        >
          <i className={styles.head} style={{ '--f': f } as CSSProperties} aria-hidden="true" />
        </div>
      </div>
    </section>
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

/** One bar per group of slices, as loud as its loudest: the music's loudness both ways from its middle. `share`: the lane's width the slices fill. */
function Bars({ values, share }: { values: number[]; share: number }) {
  const { d, n } = useMemo(() => {
    const per = Math.max(1, Math.ceil(values.length / BARS));
    const bars = Array.from({ length: Math.ceil(values.length / per) }, (_, i) => Math.max(...values.slice(i * per, (i + 1) * per)));
    const path = bars
      .map((v, i) => {
        const h = Math.min(1, Math.max(0, v)) * 50;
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
