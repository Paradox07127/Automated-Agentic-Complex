import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReleaseMailItem } from '../../data/releaseMail';
import { MarkdownView } from '../../features/codex/MarkdownView';
import { navigate } from '../../shell/nav';
import { isoToMs } from '../../domain/units';
import type { Note } from './notes';
import { timeText } from './when';
import styles from './Mail.module.css';

export interface VersionNote extends ReleaseMailItem {
  note: Note;
}

export interface MailProps {
  mail: VersionNote;
  /** 稳定版 or 开发版. */
  channel: string;
  onOpen: (url: string) => void;
}

/** An open mail: its head, the words, and what comes with it. */
export function MailSheet({ id, title, kind, note, end, children, attach, birthday }: { id: string; title: string; kind?: string; note: ReactNode; end?: string; children: ReactNode; attach?: ReactNode; birthday?: boolean }) {
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    scroll.current!.scrollTop = 0;
  }, [id]);
  return (
    <section className={styles.mail} data-birthday={birthday || undefined} aria-label={title}>
      <span className={styles.rule} data-g="title" aria-hidden="true" />
      <header className={styles.head} data-g="head">
        <h2 title={title}>{title}</h2>
        {kind && <b>{kind}</b>}
        <small>{note}</small>
        {end && <em>{end}</em>}
      </header>
      <div className={styles.body} data-g="detail">
        <div ref={scroll} className={styles.text} role="group" aria-label={title} tabIndex={0} data-mail-text="">
          {children}
        </div>
      </div>
      {attach && (
        <div className={styles.attach} data-g="attach">
          {attach}
        </div>
      )}
    </section>
  );
}

export function Mail({ mail, channel, onOpen }: MailProps) {
  const { t } = useTranslation('inbox');
  const { title, text } = mail.note;
  return (
    <MailSheet
      id={mail.id}
      title={title}
      kind={t(`kind.${mail.current ? 'current' : mail.newer ? 'newer' : 'other'}`)}
      note={
        <>
          {timeText(isoToMs(mail.published_at))}
          <span>{` · ${channel}`}</span>
        </>
      }
      end={mail.version}
      attach={
        <>
          <div className={styles.band}>{t('attachment')}</div>
          <button type="button" className={styles.card} aria-label={`GitHub ${t('releasePage')}`} onClick={() => onOpen(mail.url)}>
            <svg viewBox="0 0 16 16" width={34} height={34} fill="currentColor" aria-hidden="true" focusable="false">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
            </svg>
            <span>{t('releasePage')}</span>
          </button>
        </>
      }
    >
      <MarkdownView text={text} place={{ isEntry: () => false, onEntry: () => {}, onApp: navigate, onWeb: onOpen, keyLabel: (id) => id }} />
    </MailSheet>
  );
}
