import { useEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type ActionProgress } from '../../bridge';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import { minSec } from '../../domain/time';
import { Icon } from '../../ui';
import type { Toast } from '../../shell/feedback';
import styles from './Transport.module.css';

/** Seconds an arrow key moves; with Shift, FINE_S. */
export const STEP_S = 5;
export const FINE_S = 1;

/** While `still` holds, a report that moves only `tS` leaves the owner as it is: `Transport` reads it itself. */
export function useActionTransport(toast: Toast, still?: { readonly current: boolean }) {
  const { t } = useTranslation(['features', 'common']);
  const [progress, setProgress] = useState<ActionProgress | null>(null);
  const [seek, setSeek] = useState<{ id: string | undefined; at: number; taken: boolean } | null>(null);
  useEffect(
    () =>
      getBridge().avatar.onActionProgress((p) => {
        setProgress((was) => (still?.current && p && was?.id === p.id && was.durationS === p.durationS && was.paused === p.paused ? was : p));
        setSeek((s) => (s?.taken || p?.id !== s?.id ? null : s));
      }),
    [],
  );
  const control = (c: PlayControl) => {
    const aim = c.op === 'seek' ? { id: progress?.id, at: c.at, taken: false } : null;
    if (aim) setSeek(aim);
    void getBridge().avatar.controlAction(c).then(
      () => setSeek((s) => (s && s === aim ? { ...s, taken: true } : s)),
      (e: unknown) => {
        setSeek((s) => (s === aim ? null : s));
        if (bridgeFailure(e).code !== 'not_playing') toast(t(`character.transport.failed.${c.op}`, { reason: shellReason(e) }), { severity: 'danger' });
      },
    );
  };
  return { progress: progress && seek ? { ...progress, tS: seek.at } : progress, seeking: seek !== null, control };
}

export function PlayKey({ paused, onToggle, disabled, title }: { paused: boolean; onToggle: () => void; disabled?: boolean; title?: string | undefined }) {
  const { t } = useTranslation(['features', 'common']);
  const name = t(paused ? 'common:actions.continue' : 'common:actions.pause');
  return (
    <button type="button" className={styles.key} aria-label={name} title={title ?? name} disabled={disabled} onClick={onToggle}>
      {paused ? <Icon name="play" size={14} /> : <i className={styles.pause} aria-hidden="true" />}
    </button>
  );
}

/** A bar over `total` seconds of `id`, or over `view` of them: a press or drag and the arrow keys seek, the space key toggles; `now` null turns it off. */
export function useSeekBar(id: string | undefined, now: number | null, total: number, seek: (at: number) => void, toggle: () => void, view?: () => { from: number; span: number }) {
  const [drag, setDrag] = useState<number | null>(null);
  // The pointer that is down on the bar; read by events that come before the next render.
  const held = useRef<number | null>(null);
  const letGo = () => {
    held.current = null;
    setDrag(null);
  };
  useEffect(letGo, [id]);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), { from, span } = view?.() ?? { from: 0, span: total };
    return r.width > 0 ? from + clamp((e.clientX - r.left) / r.width, 0, 1) * span : 0;
  };
  const bar: HTMLAttributes<HTMLDivElement> = {
    onPointerDown: (e) => {
      if (now === null || e.button !== 0 || held.current !== null) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
      held.current = e.pointerId;
      setDrag(at(e));
    },
    onPointerMove: (e) => {
      if (held.current === e.pointerId) setDrag(at(e));
    },
    onPointerUp: (e) => {
      if (held.current !== e.pointerId) return;
      letGo();
      seek(at(e));
    },
    onPointerCancel: (e) => {
      if (held.current === e.pointerId) letGo();
    },
    onLostPointerCapture: (e) => {
      if (held.current === e.pointerId) letGo();
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (now === null) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') seek(clamp(now + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? FINE_S : STEP_S), 0, total));
      else if (e.key === ' ') toggle();
      else return;
      e.preventDefault();
    },
  };
  return { t: now === null ? 0 : clamp(drag ?? now, 0, total), dragging: drag !== null, bar };
}

interface TransportProps {
  progress: ActionProgress;
  onControl: (c: PlayControl) => void;
  seeking?: boolean;
  /** The keys beside the pause key. */
  previous?: ReactNode;
  next?: ReactNode;
}

export function Transport({ progress, onControl, seeking, previous, next }: TransportProps) {
  const { t: tr } = useTranslation(['features', 'common']);
  const { durationS: total, paused } = progress;
  const [own, setOwn] = useState<ActionProgress | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress(setOwn), []);
  const now = !seeking && own?.id === progress.id ? own.tS : progress.tS;
  const toggle = () => onControl({ op: paused ? 'resume' : 'pause' });
  const { t, dragging, bar } = useSeekBar(progress.id, now, total, (at) => onControl({ op: 'seek', at }), toggle);
  return (
    <div role="group" aria-label={tr('character.transport.label')} className={styles.tr} data-transport="" data-paused={paused || undefined}>
      {previous}
      <PlayKey paused={paused} onToggle={toggle} />
      {next}
      <span className={styles.time} aria-hidden="true">
        <b>{minSec(t)}</b>
        <span className={styles.of}> / </span>
        {minSec(total)}
      </span>
      <div
        role="slider"
        tabIndex={0}
        aria-label={tr('character.transport.progress')}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={t}
        aria-valuetext={`${minSec(t)} / ${minSec(total)}`}
        className={styles.bar}
        data-transport-bar=""
        data-dragging={dragging || undefined}
        {...bar}
      >
        <span className={styles.track}>
          <span className={styles.fill} style={{ width: `${total > 0 ? (t / total) * 100 : 0}%` }} />
        </span>
      </div>
    </div>
  );
}
