import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionProgress, type MmdDetail, type MmdEntry, type PreviewControl, type PreviewPosition } from '../../bridge';
import { Icon } from '../../ui';
import { GameSeg } from '../../ui/game';
import type { TransportOp } from '../../features/character/Transport';
import styles from './Timeline.module.css';

/** ← / → on the timeline. */
const STEP_S = 5;

/** m:ss.t, tenths cut down (the epsilon keeps 0.3 s from reading 0.2). */
function clock(s: number): string {
  const t = Math.floor(Math.max(0, s) * 10 + 1e-6) / 10;
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`;
}

/** The ruler's step: the shortest that leaves at most seven marks. */
const rulerStep = (total: number) => [5, 10, 15, 30, 60, 120].find((s) => total / s <= 8) ?? 300;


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

/** 时间线：播放键、时钟、来源（页内预览 / 桌面）、一次 / 循环；身体、口型、镜头切点、音源四条轨和播放头。桌面在播这支舞时跟着桌面走，否则跟着页内预览走；拖动或 ← → 跳转。 */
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
    e.currentTarget.setPointerCapture?.(e.pointerId);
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
  const step = rulerStep(total);
  const marks = Array.from({ length: Math.max(0, Math.ceil(total / step) - 1) }, (_, i) => (i + 1) * step);
  const lanes = p.detail?.lanes;
  // The lanes' slices span the entry's duration; the ruler and the playhead span `total`, which the player may report longer or shorter.
  const share = total > 0 ? p.entry.durationS / total : 1;
  const cuts = p.detail?.camera?.cuts;
  const paused = now?.paused === true;
  return (
    <section className={styles.tl} aria-label={tr('timeline.aria')} data-source={desk ? 'desktop' : 'preview'}>
      <div className={styles.ctl}>
        <button type="button" className={styles.pp} aria-label={tr(paused ? 'common:actions.continue' : 'common:actions.pause')} title={now ? tr(paused ? 'common:actions.continue' : 'common:actions.pause') : tr('timeline.notPlaying')} disabled={!now} onClick={toggle}>
          {paused ? <Icon name="play" size={14} /> : <i className={styles.pause} aria-hidden="true" />}
        </button>
        <span className={styles.clock} aria-label={tr('timeline.clock')}>
          <b>{clock(t)}</b>
          <span className={styles.of}>/ {clock(total)}</span>
        </span>
        <span className={styles.src}>
          <b>{tr(desk ? 'timeline.desktop' : 'timeline.preview')}</b>
        </span>
        <span className={styles.sp} />
        {p.baked && <GameSeg label={tr(p.canLoop ? 'timeline.playback' : 'timeline.stagePlayback')} value={p.loop ? 'loop' : 'once'} options={[{ value: 'once', label: tr('timeline.once') }, { value: 'loop', label: tr('timeline.loop') }]} onChange={(v) => p.onLoop(v === 'loop')} />}
      </div>
      <div className={styles.lanes} style={{ '--f': f } as CSSProperties}>
        <div className={styles.ruler} aria-hidden="true">
          {marks.map((s) => (
            <span key={s} style={{ left: `${(s / total) * 100}%` }}>
              {clock(s).replace(/\.0$/, '')}
            </span>
          ))}
        </div>
        <Lane row={2} label={tr('timeline.body')} lane="body" name={tr('timeline.body')}>
          <i className={styles.body} />
        </Lane>
        <Lane row={3} label={tr('library.lipSync')} lane="face" name={tr('library.lipSync')}>
          {lanes?.mouth && <Bars values={lanes.mouth} kind="mouth" share={share} />}
        </Lane>
        <Lane row={4} label={tr('library.camera')} lane="cam" name={tr('timeline.cuts')}>
          {cuts && total > 0 && <Cuts cuts={cuts} total={total} />}
        </Lane>
        <Lane row={5} label={tr('import.audio')} lane="bgm" name={tr('import.audio')}>
          {lanes?.loudness && <Bars values={lanes.loudness} kind="wave" share={share} />}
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
          aria-valuenow={t}
          aria-valuetext={`${clock(t)} / ${clock(total)}`}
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
          <i className={styles.head} aria-hidden="true" />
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
        <i className={styles.played} />
        {children}
      </div>
    </>
  );
}

/** One bar per slice: the mouth from the lane's floor, the music's loudness both ways from its middle. `share`: the lane's width the slices fill. */
function Bars({ values, kind, share }: { values: number[]; kind: 'mouth' | 'wave'; share: number }) {
  const d = useMemo(
    () =>
      values
        .map((v, i) => {
          const h = Math.min(1, Math.max(0, v)) * (kind === 'mouth' ? 86 : 44);
          return kind === 'mouth' ? `M${i} ${100 - h}V100h1V${100 - h}z` : `M${i} ${50 - h}V${50 + h}h1V${50 - h}z`;
        })
        .join(''),
    [values, kind],
  );
  return (
    <svg className={styles.svg} style={{ width: `${share * 100}%` }} viewBox={`0 0 ${values.length} 100`} preserveAspectRatio="none" data-bins={values.length} aria-hidden="true">
      <path className={styles[kind]} d={d} />
    </svg>
  );
}

function Cuts({ cuts, total }: { cuts: number[]; total: number }) {
  return (
    <svg className={styles.svg} viewBox="0 0 1000 100" preserveAspectRatio="none" data-cuts={cuts.length} aria-hidden="true">
      {cuts.map((c) => (
        <rect key={c} className={styles.cut} x={(c / total) * 1000 - 0.6} y={12} width={1.2} height={76} />
      ))}
    </svg>
  );
}
