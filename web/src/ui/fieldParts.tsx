import { useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './Field.module.css';

/** Drops float noise such as 0.30000000000000004. */
export const tidy = (v: number) => Number(v.toFixed(6));

export function Slot({ children }: { children?: ReactNode }) {
  return children == null ? null : <span className={styles.slot}>{children}</span>;
}

/** Opens TypeIn's box with this text, or closes it (null) without committing. */
export type TypeInHandle = (text: string | null) => void;

/** Slider's and OrbitPad's reading: click it to type a number; Enter or leaving the box commits, Escape drops it. */
export function TypeIn({
  value,
  text,
  label,
  min,
  max,
  disabled,
  className,
  editClassName,
  onCommit,
  onDone,
  ref,
  children,
}: {
  value: number;
  text: string;
  label: string;
  min: number;
  max: number;
  disabled?: boolean;
  className?: string;
  editClassName?: string;
  onCommit: (n: number) => void;
  onDone?: () => void;
  ref?: Ref<TypeInHandle>;
  children: ReactNode;
}) {
  const { t } = useTranslation('ui');
  const [draft, setDraftState] = useState<string | null>(null);
  // The box's text as typed, read by commit: Enter commits and the blur that follows finds nothing left to commit.
  const typed = useRef<string | null>(null);
  const setDraft = (s: string | null) => {
    typed.current = s;
    setDraftState(s);
  };
  useImperativeHandle(ref, () => setDraft, []);
  const commit = () => {
    const s = typed.current;
    if (s === null) return;
    setDraft(null);
    const n = Number(s);
    if (disabled || s.trim() === '' || !Number.isFinite(n)) return;
    onCommit(n);
  };
  if (draft === null)
    return (
      <button type="button" className={className} disabled={disabled} aria-label={t('clickToType', { label, value: text })} onClick={() => setDraft(String(value))}>
        {children}
      </button>
    );
  return (
    <input
      className={editClassName}
      type="number"
      inputMode="decimal"
      aria-label={t('range', { label, min, max })}
      min={min}
      max={max}
      step="any"
      value={draft}
      autoFocus
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commit();
          onDone?.();
        }
        if (e.key === 'Escape') {
          setDraft(null);
          onDone?.();
        }
      }}
    />
  );
}
