import { useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import { useBrief } from './useBrief';
import styles from './Field.module.css';

/** Drops float noise such as 0.30000000000000004. */
export const tidy = (v: number) => Number(v.toFixed(6));

/** Typed text as a number, full-width digits too; a comma counts only as a thousands separator ("1,000"), anything else is NaN. */
export function parseNumber(text: string): number {
  const s = text.normalize('NFKC').trim();
  if (s === '' || (s.includes(',') && !/^[-+]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(s))) return NaN;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

const NOTE_MS = 4000;

/** Shows the note in the top layer at its field: a fold's clip and the page's foot bar would cut it off. jsdom has no popovers. */
const lift = (el: HTMLElement | null) => {
  if (!el?.showPopover) return;
  el.popover = 'manual';
  el.showPopover({ source: el.parentElement! });
};

/** The field's own note for a few seconds: `tell(n)` with a typed number out of range, which took the limit, or NaN, which was refused. */
export function useValueNote({ label, min, max, unit: given }: { label: string; min: number; max: number; unit?: string | undefined }) {
  const { t } = useTranslation('ui');
  const unit = given ? ` ${given}` : '';
  const [note, setNote] = useBrief<string>(NOTE_MS);
  const tell = (n: number) =>
    setNote(Number.isNaN(n) ? t('valueNote.notNumber', { label }) : n > max ? t('valueNote.atMax', { label, value: max, unit }) : n < min ? t('valueNote.atMin', { label, value: min, unit }) : null);
  return [note && <span ref={lift} className={styles.limit} data-part="limit" role="status">{note}</span>, tell] as const;
}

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
  const [note, tell] = useValueNote({ label, min, max });
  // The box's text as typed, read by commit: Enter commits and the blur that follows finds nothing left to commit.
  const typed = useRef<string | null>(null);
  // Opened by a click: typing replaces the number. Opened by a digit typed on the slider: the next one goes after it.
  const clicked = useRef(false);
  const setDraft = (s: string | null) => {
    typed.current = s;
    setDraftState(s);
  };
  useImperativeHandle(ref, () => setDraft, []);
  const commit = () => {
    const s = typed.current;
    if (s === null) return;
    setDraft(null);
    if (disabled || s.trim() === '') return;
    const n = parseNumber(s);
    tell(n);
    if (!Number.isNaN(n)) onCommit(n);
  };
  if (draft === null)
    return (
      <>
        <button type="button" className={className} disabled={disabled} aria-label={t('clickToType', { label, value: text })} onClick={() => ((clicked.current = true), setDraft(String(value)))}>
          {children}
        </button>
        {note}
      </>
    );
  return (
    <input
      className={editClassName}
      role="spinbutton"
      inputMode="decimal"
      autoComplete="off"
      aria-label={t('range', { label, min, max })}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      value={draft}
      autoFocus
      onFocus={(e) => {
        if (clicked.current) e.currentTarget.select();
        clicked.current = false;
      }}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return e.stopPropagation();
        if (e.key === 'Enter') {
          commit();
          onDone?.();
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          setDraft(null);
          onDone?.();
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const n = parseNumber(draft);
          setDraft(String(tidy(clamp((Number.isNaN(n) ? value : n) + (e.key === 'ArrowUp' ? 1 : -1), min, max))));
        }
      }}
    />
  );
}
