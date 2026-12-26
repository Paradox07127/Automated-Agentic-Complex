import { useId, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import { useCompact } from './compact';
import { Slot } from './fieldParts';
import styles from './Field.module.css';

export interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size' | 'prefix' | 'value' | 'className' | 'style' | 'aria-label'> {
  label: string;
  /** 当前文字；不给时由 defaultValue 起头、不受控 */
  value?: string;
  onChange?: (value: string) => void;
  size?: 'md' | 'sm' | 'inline';
  disabledReason?: string;
  invalid?: boolean;
  error?: string;
  prefix?: ReactNode;
  suffix?: ReactNode;
  mono?: boolean;
  look?: 'capsule';
  inputRef?: Ref<HTMLInputElement>;
}

export function Field({ label, value, onChange, onKeyDown, size: asked, disabled, disabledReason, invalid, error, prefix, suffix, mono, look, inputRef, ...rest }: FieldProps) {
  const compact = useCompact();
  const size = asked ?? (compact ? 'sm' : 'md');
  const id = useId();
  const err = (invalid && error) || undefined;
  const note = err ?? ((disabled && disabledReason) || undefined);
  return (
    <span className={styles.field} data-stub="Field" data-size={size} data-look={look} data-invalid={invalid || undefined} data-disabled={disabled || undefined} data-mono={mono || undefined}>
      <span className={styles.box}>
        <Slot>{prefix}</Slot>
        <input
          {...rest}
          ref={inputRef}
          className={styles.input}
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-invalid={invalid || undefined}
          aria-describedby={note && id}
          aria-errormessage={err && id}
          onChange={(e) => onChange?.(e.currentTarget.value)}
          onKeyDown={(e) => e.nativeEvent.isComposing ? e.stopPropagation() : onKeyDown?.(e)}
        />
        <Slot>{suffix}</Slot>
      </span>
      {note && (
        <span id={id} className={styles.note} data-kind={err ? 'error' : 'why'}>
          {note}
        </span>
      )}
    </span>
  );
}
