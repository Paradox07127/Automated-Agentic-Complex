import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReleaseMailItem } from '../../data/releaseMail';
import { MarkdownView } from '../../features/codex/MarkdownView';
import { navigate } from '../../shell/nav';
import { isoToMs } from '../../domain/units';
import { changes, inline, type Inline, type Note } from './notes';
import { timeText } from './when';
import styles from './Mail.module.css';

/** One release and its notes in the display language. */
export interface VersionNote extends ReleaseMailItem {
  note: Note;
}

export interface MailProps {
  mail: VersionNote;
  /** 稳定版 or 开发版. */
  channel: string;
  onOpen: (url: string) => void;
}

/** One version as a mail: its head, the notes section by section, and its GitHub page as the attachment. */
export function Mail({ mail, channel, onOpen }: MailProps) {
  const { t } = useTranslation('inbox');
  const { title, sections } = mail.note;
  const text = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    text.current!.scrollTop = 0;
  }, [mail.id]);
  return (
    <section className={styles.mail} aria-label={title}>
      <span className={styles.rule} data-g="title" aria-hidden="true" />
      <header className={styles.head} data-g="head">
        <h2 title={title}>{title}</h2>
        <b>{t(`kind.${mail.current ? 'current' : mail.newer ? 'newer' : 'other'}`)}</b>
        <small>
          {timeText(isoToMs(mail.published_at))}
          <span>{` · ${channel}`}</span>
        </small>
        <em>{mail.version}</em>
      </header>
      <div className={styles.body} data-g="detail">
        <div ref={text} className={styles.text} role="group" aria-label={title} tabIndex={0} data-mail-text="" data-selectable="">
          {sections.map((s, i) => (
            <section key={i}>
              {(s.kind || s.title) && (
                <h3>
                  {s.kind ? t(`section.${s.kind}`) : <Text parts={inline(s.title)} onOpen={onOpen} />}
                  <small>{changes(s.items)}</small>
                </h3>
              )}
              {s.items.map((item, n) => (
                <Entry key={n} text={item} onOpen={onOpen} />
              ))}
            </section>
          ))}
        </div>
      </div>
      <div className={styles.attach} data-g="attach">
        <div className={styles.band}>{t('attachment')}</div>
        <button type="button" className={styles.card} aria-label={`GitHub ${t('releasePage')}`} onClick={() => onOpen(mail.url)}>
          <svg viewBox="0 0 16 16" width={34} height={34} fill="currentColor" aria-hidden="true" focusable="false">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
          </svg>
          <span>{t('releasePage')}</span>
        </button>
      </div>
    </section>
  );
}

/** One entry: its text, and its sub-entries or table under it. */
function Entry({ text, onOpen }: { text: string; onOpen: (url: string) => void }) {
  const [first = '', ...under] = text.startsWith('|') ? ['', text] : text.split('\n');
  return (
    <>
      {first && (
        <p>
          <Text parts={inline(first)} onOpen={onOpen} />
        </p>
      )}
      {under.length > 0 && (
        <div className={styles.under}>
          <MarkdownView text={under.join('\n')} place={{ isEntry: () => false, onEntry: () => {}, onApp: navigate, onWeb: onOpen, keyLabel: (id) => id }} />
        </div>
      )}
    </>
  );
}

/** Inline Markdown as text nodes and elements of our own; a link opens in the browser. */
function Text({ parts, onOpen }: { parts: Inline[]; onOpen: (url: string) => void }) {
  return parts.map((p, i) => {
    if (p.kind === 'text') return p.text;
    if (p.kind === 'code') return <code key={i}>{p.text}</code>;
    const inner = <Text parts={p.children} onOpen={onOpen} />;
    if (p.kind === 'bold') return <b key={i}>{inner}</b>;
    const go = (e: MouseEvent) => {
      e.preventDefault();
      onOpen(p.url);
    };
    return (
      <a key={i} href={p.url} data-issue={p.issue || undefined} title={p.url} onClick={go} onAuxClick={(e) => e.button === 1 && go(e)}>
        {inner}
      </a>
    );
  });
}
