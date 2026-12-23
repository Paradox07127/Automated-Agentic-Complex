import type { CompositionEventHandler, KeyboardEventHandler, ReactNode, Ref } from 'react';
import styles from './InputCapsule.module.css';

/** 白色输入胶囊 */
export interface InputCapsuleProps {
  size: 'lg' | 'sm';
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  label: string;
  rows?: number;
  readOnly?: boolean;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  onCompositionStart?: CompositionEventHandler<HTMLTextAreaElement>;
  onCompositionEnd?: CompositionEventHandler<HTMLTextAreaElement>;
  textareaRef?: Ref<HTMLTextAreaElement>;
  keys?: ReactNode;
  /** lg：↩ 键帽发送；不给时没有 */
  send?: { label: string; disabled: boolean; onSend: () => void };
  failed?: boolean;
}

export function InputCapsule({ size, value, onChange, placeholder, label, rows = 1, readOnly, onKeyDown, onCompositionStart, onCompositionEnd, textareaRef, keys, send, failed }: InputCapsuleProps) {
  return (
    <div className={styles.cap} data-stub="InputCapsule" data-depth="" data-size={size} data-failed={failed || undefined} data-theme="light">
      <span className={styles.field}>
        <textarea
          ref={textareaRef}
          className={styles.ta}
          rows={rows}
          value={value}
          readOnly={readOnly}
          aria-label={label}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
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
