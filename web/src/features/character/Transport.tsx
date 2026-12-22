import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionProgress } from '../../bridge';
import { Icon } from '../../ui';
import type { Toast } from '../../shell/feedback';
import styles from './Transport.module.css';

export type TransportOp = 'pause' | 'resume' | 'seek';
/** ← / → on the bar. */
const STEP_S = 5;

/** m:ss, or h:mm:ss from an hour; whole seconds, cut down. */
export function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), ss = String(t % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The shell's report of the desktop play (`avatar.onActionProgress`) and the page's control of it; a seek shows where it
 *  was let go until her first report after she took it. While `still` holds, a report that moves only `tS` leaves the
 *  owner as it is: `Transport` reads it itself. */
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
    if (op === 'seek' && at !== undefined) setSeek({ at, taken: false });
    void (op === 'seek' ? getBridge().avatar.controlAction(op, at) : getBridge().avatar.controlAction(op)).then(
      () => setSeek((s) => (s && s.at === at ? { ...s, taken: true } : s)),
      (e: unknown) => {
        setSeek(null);
        const code = (e as { code?: string } | null)?.code;
        const reason = code === 'busy' ? 'character.transport.dragging' : code === 'not_implemented' ? 'character.notSupported' : 'character.rendererNoResponse';
        if (code !== 'not_playing') toast(t(`character.transport.failed.${op}`, { reason: t(reason) }), { severity: 'danger' });
      },
    );
  };
  return { progress: progress && seek ? { ...progress, tS: Math.min(seek.at, progress.durationS) } : progress, seeking: seek !== null, control };
}

export interface PlayKeyProps {
  paused: boolean;
  onToggle: () => void;
  /** Nothing plays: greyed, and `title` says why. */
  disabled?: boolean;
  /** The hover tip; absent, the key's own name. */
  title?: string;
}

/** 暂停 / 继续圆键：桌面播放器和舞蹈时间线共用这一个。 */
export function PlayKey({ paused, onToggle, disabled, title }: PlayKeyProps) {
  const { t } = useTranslation(['features', 'common']);
  const name = t(paused ? 'common:actions.continue' : 'common:actions.pause');
  return (
    <button type="button" className={styles.key} aria-label={name} title={title ?? name} disabled={disabled} onClick={onToggle}>
      {paused ? <Icon name="play" size={14} /> : <i className={styles.pause} aria-hidden="true" />}
    </button>
  );
}

export interface TransportProps {
  progress: ActionProgress;
  onControl: (op: TransportOp, at?: number) => void;
  /** A seek is out: `progress.tS` is where it was let go. Else the bar follows her newest report of this play. */
  seeking?: boolean;
}

/** 桌面播放器：暂停 / 继续方键、已播 / 总长（数字字体）、一条可点可拖的进度线（黄色已播段、白菱形头）；进度线上 ← / → 跳 5 秒，空格暂停或继续。 */
export function Transport({ progress, onControl, seeking }: TransportProps) {
  const { t: tr } = useTranslation(['features', 'common']);
  const { durationS: total, paused } = progress;
  const [drag, setDrag] = useState<number | null>(null);
  // The pointer is down on the bar; read by events that come before the next render.
  const held = useRef(false);
  const barRef = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState<ActionProgress | null>(null);
  useEffect(() => getBridge().avatar.onActionProgress(setOwn), []);
  const now = !seeking && own?.id === progress.id ? own.tS : progress.tS;
  const t = Math.min(total, Math.max(0, drag ?? now));
  const at = (clientX: number) => {
    const r = barRef.current!.getBoundingClientRect();
    return r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * total : 0;
  };
  const toggle = () => onControl(paused ? 'resume' : 'pause');
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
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
    onControl('seek', at(e.clientX));
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') onControl('seek', Math.min(total, Math.max(0, now + (e.key === 'ArrowLeft' ? -STEP_S : STEP_S))));
    else if (e.key === ' ') toggle();
    else return;
    e.preventDefault();
  };
  const text = `${clock(t)} / ${clock(total)}`;
  return (
    <div role="group" aria-label={tr('character.transport.label')} className={styles.tr} data-transport="" data-paused={paused || undefined}>
      <PlayKey paused={paused} onToggle={toggle} />
      <span className={styles.time} aria-hidden="true">
        <b>{clock(t)}</b>
        <span className={styles.of}> / </span>
        {clock(total)}
      </span>
      <div
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label={tr('character.transport.progress')}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={t}
        aria-valuetext={text}
        className={styles.bar}
        data-transport-bar=""
        data-dragging={drag !== null || undefined}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          held.current = false;
          setDrag(null);
        }}
        onKeyDown={key}
      >
        <span className={styles.track}>
          <span className={styles.fill} style={{ width: `${total > 0 ? (t / total) * 100 : 0}%` }} />
        </span>
      </div>
    </div>
  );
}
