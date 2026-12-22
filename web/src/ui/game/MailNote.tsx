import type { ReactNode, Ref } from 'react';
import styles from './MailNote.module.css';

/** 收件箱详情（游戏邮件正文）：深色头里标题句、黄色类别、右下时间；正文一段说明，灰底引文块（小标题 + 原话），再一个可改的白色单行框。撑满所在的列。 */
export interface MailNoteProps {
  title: string;
  /** 标题下的黄色类别字 */
  kind: string;
  /** 头部右下的时间 */
  time: ReactNode;
  /** 正文第一段 */
  lead: ReactNode;
  /** 引文块的小标题和内容 */
  quote: { title: string; body: ReactNode };
  /** 可改的那一句 */
  text: string;
  /** 改之前的原句：改过时 Esc 改回它 */
  original: string;
  /** 文本框的读屏名称 */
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
