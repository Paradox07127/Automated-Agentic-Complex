import type { ReactNode, TextareaHTMLAttributes } from 'react';
import { Slot } from './fieldParts';
import styles from './Field.module.css';

export interface TextAreaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'prefix' | 'value' | 'className' | 'style' | 'aria-label'> {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  rows?: number;
  autoGrow?: boolean;
  suffix?: ReactNode;
  look?: 'capsule';
}

export function TextArea({ label, onChange, rows = 3, autoGrow, suffix, look, ...rest }: TextAreaProps) {
  return (
    <span className={styles.field} data-stub="TextArea" data-multi="" data-size="md" data-autogrow={autoGrow || undefined} data-disabled={rest.disabled || undefined} data-look={look}>
      <span className={styles.box} data-depth={look && ''}>
        <textarea {...rest} className={styles.input} rows={autoGrow ? 1 : rows} aria-label={label} onChange={(e) => onChange?.(e.currentTarget.value)} />
        <Slot>{suffix}</Slot>
      </span>
    </span>
  );
}
