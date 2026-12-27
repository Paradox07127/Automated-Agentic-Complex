import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import { Icon } from '../../../../ui/Icon';
import styles from './InputCapsule.module.css';

/** 白色输入胶囊 */
interface InputCapsuleProps {
  id?: string;
  /** lg: a card of its own; row: the same row inside a card; sm: the talk window's. */
  size: 'lg' | 'row' | 'sm';
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  label: string;
  rows?: number;
  readOnly?: boolean;
  maxLength?: number;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  textareaRef?: Ref<HTMLTextAreaElement>;
  /** Before the field. */
  lead?: ReactNode;
  keys?: ReactNode;
  /** The round send button, last in the row. */
  send?: { id?: string; label: string; disabled: boolean; onSend: () => void } | undefined;
  failed?: boolean;
}

export function InputCapsule({ id, size, value, onChange, placeholder, label, rows = 1, readOnly, maxLength, onKeyDown, textareaRef, lead, keys, send, failed }: InputCapsuleProps) {
  return (
    <div className={size === 'lg' ? styles.own : styles.cap} data-stub="InputCapsule" data-size={size} data-failed={failed || undefined} data-theme="light">
      {lead}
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
        <button id={send.id} type="button" className={styles.send} aria-label={send.label} title={send.label} disabled={send.disabled} onClick={send.onSend}>
          <Icon name="send" size={15} />
        </button>
      )}
    </div>
  );
}
