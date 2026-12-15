import type { VisualStateKey } from '../../domain/states';
import { StatusLamp } from '../../ui/game';
import styles from './Steps.module.css';

export interface Choice {
  value: string;
  label: string;
  /** The line under the name: whether it can be used. */
  state?: { tone: VisualStateKey; text: string };
  disabled?: boolean;
}

/** A pick among equal cells, all in view: the kernel. */
export function Choices({ label, value, options, disabled, onChange }: { label: string; value: string; options: Choice[]; disabled?: boolean; onChange: (value: string) => void }) {
  return (
    <div className={styles.choices} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} disabled={disabled || o.disabled} className={styles.choice} onClick={() => o.value !== value && onChange(o.value)}>
          <b>{o.label}</b>
          {o.state && <StatusLamp size="sm" wrap state={o.state.tone} label={o.state.text} />}
        </button>
      ))}
    </div>
  );
}
