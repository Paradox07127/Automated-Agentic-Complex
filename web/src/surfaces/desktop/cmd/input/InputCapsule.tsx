import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import styles from './InputCapsule.module.css';

/** 白色输入胶囊 */
interface InputCapsuleProps {
  id?: string;
  size: 'lg' | 'sm';
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  label: string;
  rows?: number;
  readOnly?: boolean;
  maxLength?: number;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  textareaRef?: Ref<HTMLTextAreaElement>;
  keys?: ReactNode;
  /** lg：↩ 键帽发送；不给时没有 */
  send?: { label: string; disabled: boolean; onSend: () => void };
  failed?: boolean;
}

export function InputCapsule({ id, size, value, onChange, placeholder, label, rows = 1, readOnly, maxLength, onKeyDown, textareaRef, keys, send, failed }: InputCapsuleProps) {
  return (
    <div className={styles.cap} data-stub="InputCapsule" data-size={size} data-failed={failed || undefined} data-theme="light">
      <span className={styles.field}>
        <textarea
          ref={textareaRef}
          id={id}
          className={styles.ta}
          rows={rows}
          value={value}
          readOnly={readOnly}
          maxLength={maxLength}
          aria-label={label}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {value === '' && (
          <span className={styles.ph} aria-hidden="true">
            {placeholder}
          </span>
        )}
      </span>
      {keys}
      {send && (
        <button type="button" className={styles.send} aria-label={send.label} aria-disabled={send.disabled || undefined} onClick={() => !send.disabled && send.onSend()}>
          <span aria-hidden="true">↩</span>
        </button>
      )}
    </div>
  );
}
