import type { ReactNode, Ref } from 'react';
import styles from './MailNote.module.css';

/** 收件箱详情（游戏邮件正文） */
export interface MailNoteProps {
  title: string;
  kind: string;
  time: ReactNode;
  lead: ReactNode;
  quote: { title: string; body: ReactNode };
  text: string;
  original: string;
  textLabel: string;
  maxLength?: number;
  onText: (v: string) => void;
  textRef?: Ref<HTMLTextAreaElement>;
}

export function MailNote({ title, kind, time, lead, quote, text, original, textLabel, maxLength, onText, textRef }: MailNoteProps) {
  return (
    <section className={styles.note} data-stub="MailNote">
      <header className={styles.hd}>
        <b>{title}</b>
        <small>{kind}</small>
        <em>{time}</em>
      </header>
      <div className={styles.bd}>
        {lead}
        <div className={styles.src}>
          <b>{quote.title}</b>
          {quote.body}
        </div>
        {/* One line: a memory is one sentence, so Enter adds no line break. */}
        <textarea
          ref={textRef}
          className={styles.edit}
          rows={1}
          wrap="off"
          value={text}
          maxLength={maxLength}
          aria-label={textLabel}
          onChange={(e) => onText(e.currentTarget.value.replace(/\n/g, ' '))}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') e.preventDefault();
            else if (e.key === 'Escape' && text !== original) {
              e.preventDefault();
              onText(original);
            }
          }}
        />
      </div>
    </section>
  );
}
