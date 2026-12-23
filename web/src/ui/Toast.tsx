import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import type { Severity } from '../domain';
import { Btn } from './Btn';
import { useGameClip } from './fx';
import { IconBtn } from './IconBtn';
import { isStill } from './still';
import styles from './Toast.module.css';

export interface ToastProps {
  message: string;
  severity?: Severity;
  action?: { label: string; onClick?: () => void };
  persistent?: boolean;
  onClose?: () => void;
}

const HOLD = 2500;
const HOLD_ACTION = 4000;
const HOLD_LONG = 5000;
/** Matches --ef-dur-g-toast-out: the toast stays mounted while its exit plays. */
const OUT = 167;
export const GLYPH: Partial<Record<Severity, string>> = {
  danger: 'M1.2 1.2h7.6v7.6H1.2z',
  warning: 'M5 .8 9.6 9.2H.4z',
  success: 'M1.2 5.2 4 8l5-5.6',
  info: 'M5 2.4a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2z',
};

export function Toast({ message, severity = 'neutral', action, persistent, onClose }: ToastProps) {
  const { t } = useTranslation();
  const [hover, setHover] = useState(false);
  const [gone, setGone] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.toastIn, root, { autoplay: true });
  const out = useGameClip(gameClips.toastOut, root);
  // A message with a second line carries a service's own error text: it stays until read and shows whole.
  const cause = message.includes('\n');
  const long = persistent || cause || (severity === 'danger' && action != null);
  const hold = long ? HOLD_LONG : action ? HOLD_ACTION : HOLD;
  const latest = useRef(onClose);
  latest.current = onClose;
  const left = useRef(false);
  const close = useCallback(() => {
    if (left.current) return;
    left.current = true;
    setLeaving(true);
    void out.play();
    setTimeout(() => {
      setGone(true);
      latest.current?.();
    }, OUT);
  }, [out]);

  // No mouseleave arrives when the pointer exits the window from the toast or the app loses focus, so hover would stick.
  useEffect(() => {
    if (!hover) return;
    const off = () => setHover(false);
    window.addEventListener('blur', off);
    document.documentElement.addEventListener('mouseleave', off);
    return () => {
      window.removeEventListener('blur', off);
      document.documentElement.removeEventListener('mouseleave', off);
    };
  }, [hover]);

  // Hover pauses the timer; still screenshots and a service's error text never time out.
  useEffect(() => {
    if (cause || hover || leaving || isStill()) return;
    const t = setTimeout(close, hold);
    return () => clearTimeout(t);
  }, [cause, hover, leaving, close, hold]);

  if (gone) return null;

  const d = GLYPH[severity];
  return (
    // The toast surface is dark in both themes, so its content reads dark-theme tokens.
    <div
      ref={root}
      data-theme="dark"
      role={severity === 'danger' ? 'alert' : 'status'}
      className={styles.toast}
      data-stub="Toast"
      data-severity={severity}
      data-persistent={long || undefined}
      data-cause={cause || undefined}
      data-leaving={leaving || undefined}
      inert={leaving}
      data-g="toast"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {d && (
        <svg className={styles.glyph} data-g="label" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d={d} fill={severity === 'success' ? 'none' : 'currentColor'} stroke={severity === 'success' ? 'currentColor' : 'none'} strokeWidth="1.9" />
        </svg>
      )}
      <span className={styles.msg} data-g="text">
        {message}
      </span>
      {action && (
        <span className={styles.action} data-g="label">
          <Btn
            variant="text"
            size="sm"
            onClick={() => {
              // One shot: a second press during the exit finds the toast already leaving.
              if (left.current) return;
              close();
              action.onClick?.();
            }}
          >
            {action.label}
          </Btn>
        </span>
      )}
      {long && <IconBtn icon="close" label={t('actions.close')} size="sm" onClick={close} />}
    </div>
  );
}
