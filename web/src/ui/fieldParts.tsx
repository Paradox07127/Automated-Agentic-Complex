import { useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './Field.module.css';

/** Field and TextArea's shared outer frame: the line under the box says why it is disabled, or what is wrong. */
/** Drops float noise such as 0.30000000000000004. */
export const tidy = (v: number) => Number(v.toFixed(6));

export function useFieldNote({ disabled, disabledReason, invalid, error }: { disabled?: boolean; disabledReason?: string; invalid?: boolean; error?: string }) {
  const id = useId();
  const err = invalid && error ? error : undefined;
  const why = !err && disabled && disabledReason ? disabledReason : undefined;
  const text = err ?? why;
  return {
    aria: {
      'aria-invalid': invalid || undefined,
      'aria-describedby': text ? id : undefined,
      'aria-errormessage': err ? id : undefined,
    },
    note: text ? (
      <span id={id} className={styles.note} data-kind={err ? 'error' : 'why'}>
        {text}
      </span>
    ) : null,
  };
}

/** A prefix or suffix slot inside the box. */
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
  /** The box's first text */
  value: number;
  /** The reading as read aloud */
  text: string;
  label: string;
  min: number;
  max: number;
  disabled?: boolean;
  /** The reading button */
  className?: string;
  /** The number box */
  editClassName?: string;
  /** A finite number as typed, not yet kept in range */
  onCommit: (n: number) => void;
  /** After Enter or Escape */
  onDone?: () => void;
  ref?: Ref<TypeInHandle>;
  /** The reading */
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
