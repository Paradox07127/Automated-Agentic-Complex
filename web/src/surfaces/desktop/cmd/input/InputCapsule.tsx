import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import { IconBtn } from '../../../../ui/IconBtn';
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
  readOnly?: boolean;
  maxLength?: number;
  onKeyDown?: KeyboardEventHandler<HTMLTextAreaElement>;
  textareaRef?: Ref<HTMLTextAreaElement>;
  /** Before the field. */
  lead?: ReactNode;
  keys?: ReactNode;
  /** The round send button, after the field. */
  send?: { id?: string; label: string; disabled: boolean; onSend: () => void } | undefined;
  /** ✕, last in the row, where it stays when the send button comes. */
  close?: { label: string; onClose: () => void } | undefined;
  failed?: boolean;
}

export function InputCapsule({ id, size, value, onChange, placeholder, label, readOnly, maxLength, onKeyDown, textareaRef, lead, keys, send, close, failed }: InputCapsuleProps) {
  return (
    <div className={size === 'lg' ? styles.own : styles.cap} data-stub="InputCapsule" data-size={size} data-failed={failed || undefined} data-theme="light">
      {lead}
      <span className={styles.field}>
        <textarea
          ref={textareaRef}
          id={id}
          className={styles.ta}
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
        <span className={styles.send}><IconBtn id={send.id} icon="send" shape="disc" primary label={send.label} disabled={send.disabled} onClick={send.onSend} /></span>
      )}
      {close && <span className={styles.close}><IconBtn icon="close" shape="bare" label={close.label} onClick={close.onClose} /></span>}
    </div>
  );
}
