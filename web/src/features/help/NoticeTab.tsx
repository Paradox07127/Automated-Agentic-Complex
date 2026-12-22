import { useEffect } from 'react';
import { intlLocale } from '../../i18n';
import { MarkdownView } from '../codex/MarkdownView';
import type { CodexNotice } from '../codex/types';
import styles from './HelpPanel.module.css';
import { noticeText } from './open';
import { Paper, Strip, type HelpActions } from './parts';

/** A notice's id among the mails and notices the user has read. */
export const noticeMail = (n: Pick<CodexNotice, 'id'>): string => `notice:${n.id}`;

function Banner({ line }: { line: string }) {
  return (
    <div className={styles.banner} data-banner="">
      <i className={styles.dots} />
      <b className={styles.ghost} aria-hidden="true">
        AGENTIC
      </b>
      <i className={styles.burst} />
      <i className={styles.shard} />
      <i className={styles.lines} />
      <i className={styles.bar} />
      <span className={styles.maker} aria-hidden="true">
        AC<small>AGENTIC COMPLEX</small>
      </span>
      <p>{line}</p>
    </div>
  );
}

interface NoticeTabProps {
  notices: readonly CodexNotice[];
  current: CodexNotice | undefined;
  read: ReadonlySet<string>;
  markRead: (ids: string[]) => Promise<void>;
  onPick: (id: string) => void;
  actions: HelpActions;
}

export function NoticeList({ notices, current, read, onPick }: Pick<NoticeTabProps, 'notices' | 'current' | 'read' | 'onPick'>) {
  return notices.map((n, i) => (
    <Strip
      key={n.id}
      index={i}
      on={n.id === current?.id}
      top={n.date.slice(8)}
      bottom={new Intl.DateTimeFormat(intlLocale(), { month: 'short' }).format(new Date(`${n.date}T00:00`))}
      title={noticeText(n).title}
      fresh={!read.has(noticeMail(n))}
      onPick={() => onPick(n.id)}
    />
  ));
}

export function NoticePaper({ current, markRead, actions }: Pick<NoticeTabProps, 'markRead' | 'actions'> & { current: CodexNotice }) {
  // Once per notice shown: a failed save would otherwise be sent again at each render.
  useEffect(() => void markRead([noticeMail(current)]), [current.id]);
  const { title, banner, body } = noticeText(current);
  return (
    <Paper title={title} banner={banner && <Banner line={banner} />}>
      <MarkdownView text={body} place={actions} />
    </Paper>
  );
}
