import { useEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge, type ActionProgress } from '../../bridge';
import { bridgeFailure } from '../../domain/errorText';
import { Icon } from '../../ui';
import type { Toast } from '../../shell/feedback';
import styles from './Transport.module.css';

export type TransportOp = 'pause' | 'resume' | 'seek';
const STEP_S = 5;

function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), ss = String(t % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** While `still` holds, a report that moves only `tS` leaves the owner as it is: `Transport` reads it itself. */
export function useActionTransport(toast: Toast, still?: { readonly current: boolean }) {
  const { t } = useTranslation(['features', 'common']);
  const [progress, setProgress] = useState<ActionProgress | null>(null);
  const [seek, setSeek] = useState<{ at: number; taken: boolean } | null>(null);
  useEffect(
    () =>
      getBridge().avatar.onActionProgress((p) => {
        setProgress((was) => (still?.current && p && was?.id === p.id && was.durationS === p.durationS && was.paused === p.paused ? was : p));
        setSeek((s) => (s?.taken || p === null ? null : s));
      }),
    [],
  );
  const control = (op: TransportOp, at?: number) => {
    if (at !== undefined) setSeek({ at, taken: false });
    void (op === 'seek' ? getBridge().avatar.controlAction(op, at) : getBridge().avatar.controlAction(op)).then(
      () => setSeek((s) => (s && s.at === at ? { ...s, taken: true } : s)),
      (e: unknown) => {
        setSeek(null);
        const code = bridgeFailure(e).code;
        const reason = code === 'busy' ? 'character.transport.dragging' : code === 'not_implemented' ? 'character.notSupported' : 'character.rendererNoResponse';
        if (code !== 'not_playing') toast(t(`character.transport.failed.${op}`, { reason: t(reason) }), { severity: 'danger' });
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

/** A bar over `total` seconds: a press or drag and the arrow keys seek, the space key toggles; `now` null turns it off. */
export function useSeekBar(now: number | null, total: number, seek: (at: number) => void, toggle: () => void) {
  const [drag, setDrag] = useState<number | null>(null);
  // The pointer is down on the bar; read by events that come before the next render.
  const held = useRef(false);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return r.width > 0 ? clamp((e.clientX - r.left) / r.width, 0, 1) * total : 0;
  };
  const bar: HTMLAttributes<HTMLDivElement> = {
    onPointerDown: (e) => {
      if (now === null || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
      held.current = true;
      setDrag(at(e));
    },
    onPointerMove: (e) => {
      if (held.current) setDrag(at(e));
    },
    onPointerUp: (e) => {
      if (!held.current) return;
      held.current = false;
      setDrag(null);
      seek(at(e));
    },
    onPointerCancel: () => {
      held.current = false;
      setDrag(null);
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (now === null) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') seek(clamp(now + (e.key === 'ArrowLeft' ? -STEP_S : STEP_S), 0, total));
      else if (e.key === ' ') toggle();
      else return;
      e.preventDefault();
    },
  };
  return { t: now === null ? 0 : clamp(drag ?? now, 0, total), dragging: drag !== null, bar };
}

export function Transport({ progress, onControl, seeking }: { progress: ActionProgress; onControl: (op: TransportOp, at?: number) => void; seeking?: boolean }) {
  const { t: tr } = useTranslation(['features', 'common']);
  const { durationS: total, paused } = progress;
  const [own, setOwn] = useState<ActionProgress | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress(setOwn), []);
  const now = !seeking && own?.id === progress.id ? own.tS : progress.tS;
  const toggle = () => onControl(paused ? 'resume' : 'pause');
  const { t, dragging, bar } = useSeekBar(now, total, (at) => onControl('seek', at), toggle);
  return (
    <div role="group" aria-label={tr('character.transport.label')} className={styles.tr} data-transport="" data-paused={paused || undefined}>
      <PlayKey paused={paused} onToggle={toggle} />
      <span className={styles.time} aria-hidden="true">
        <b>{clock(t)}</b>
        <span className={styles.of}> / </span>
        {clock(total)}
      </span>
      <div
        role="slider"
        tabIndex={0}
        aria-label={tr('character.transport.progress')}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={t}
        aria-valuetext={`${clock(t)} / ${clock(total)}`}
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
