import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { messageTarget, readMessages, useMessages } from '../../data/messages';
import { useReleaseMail } from '../../data/releaseMail';
import { gameClips } from '../../design/gameClips.generated';
import { bridgeFailure, explain } from '../../domain/errorText';
import { isoToMs } from '../../domain/units';
import { language } from '../../i18n';
import { usePageParams } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Btn, delayClip, Icon, PageEmpty, pageKeysOff, ReadIssue, Skel, useGameClip } from '../../ui';
import { Diamond, Ground, VersionMail, WikiTabs, type VersionMailProps } from '../../ui/game';
import { Mail, MailSheet, type VersionNote } from './Mail';
import { readNote } from './notes';
import { dayText, timeText } from './when';
import styles from './Page.module.css';

/** The rows come in this long after one another; those past the first screen come with its last. */
const CELL_STEP_MS = 33;
const CELLS = 10;

type Tab = 'messages' | 'updates';

const MESSAGE_ICON = { task: 'check', update: 'refresh', notice: 'bell', letter: 'mail' } as const;

export function InboxPage() {
  const { t } = useTranslation('inbox');
  const q = usePageParams();
  const linked: Tab = q.get('tab') === 'updates' || (q.has('sel') && !q.get('sel')!.startsWith('letter-')) ? 'updates' : 'messages';
  const [tab, setTab] = useState(linked);
  useEffect(() => setTab(linked), [q, linked]);
  const inbox = useMessages();
  const updates = useReleaseMail().unread;
  const messages = inbox.data?.filter((m) => m.unread).length ?? 0;
  const tabs = (
    <WikiTabs
      label={t('tabs.label')}
      value={tab}
      onChange={(id) => setTab(id as Tab)}
      tabs={[
        { id: 'messages', label: t('tabs.messages'), icon: 'bell', mark: messages > 0 ? t('unreadMessage', { count: messages }) : undefined },
        { id: 'updates', label: t('tabs.updates'), icon: 'mail', mark: updates > 0 ? t('unread', { count: updates }) : undefined },
      ]}
    />
  );
  return tab === 'messages' ? <Messages tabs={tabs} inbox={inbox} unread={messages} /> : <Updates tabs={tabs} />;
}

function Messages({ tabs, inbox, unread }: { tabs: ReactNode; inbox: ReturnType<typeof useMessages>; unread: number }) {
  const { t } = useTranslation(['inbox', 'common']);
  const messages = inbox.data;
  const read = (which: Parameters<typeof readMessages>[0]): void =>
    void readMessages(which).catch((e: unknown) =>
      toast(t('readFailed', { reason: explain(e).text }), { severity: 'danger', action: { label: t('common:actions.retry'), onClick: () => read(which) } }));
  const issue = <ReadIssue q={inbox} what={t('tabs.messages')} />;
  const foot = (
    <span className={styles.keys} data-g="listBtns">
      <AllRead unread={unread} none={t('noUnreadMessage')} onRead={() => read({ all: true })} />
    </span>
  );
  if (!messages || messages.length === 0)
    return (
      <Blank tabs={tabs} issue={issue} foot={foot}>
        {messages ? <PageEmpty mark={<Icon name="bell" />} title={t('none.noMessages')} desc={t('none.noMessagesDesc')} /> : <Skel rows={5} height={70} still={inbox.status === 'error'} />}
      </Blank>
    );
  return (
    <Box
      label={t('tabs.messages')}
      tabs={tabs}
      foot={foot}
      count={unread > 0 ? t('unreadMessage', { count: unread }) : t('caughtUp')}
      issue={issue}
      onRead={(id) => read({ id })}
      items={messages.map((m) => {
        const to = messageTarget(m.id, m.session_id);
        const kind = m.letter !== undefined ? 'letter' : !to ? 'notice' : to.page === 'tasks' ? 'task' : 'update';
        const at = timeText(m.at * 1000);
        return {
          key: m.id,
          id: m.id,
          read: !m.unread,
          row: { title: m.text, sub: at, icon: MESSAGE_ICON[kind] },
          detail: (
            <MailSheet id={m.id} title={kind === 'letter' ? m.text : t(`message.${kind}`)} note={at} birthday={kind === 'letter'}>
              <p className={styles.words} data-selectable="">
                {m.letter ?? m.text}
              </p>
            </MailSheet>
          ),
          action: to && kind !== 'letter' && (
            <Btn size="lg" variant="ghost" go onClick={() => navigate(to)}>
              {t(kind === 'task' ? 'goTask' : 'goUpdate')}
            </Btn>
          ),
        };
      })}
    />
  );
}

/** The tabs over the list, on its rule. */
function Head({ tabs, count }: { tabs: ReactNode; count: string | null }) {
  return (
    <header className={styles.hd} data-g="title">
      {tabs}
      <span role="status">{count}</span>
    </header>
  );
}

function AllRead({ unread, none, onRead }: { unread: number; none: string; onRead: () => void }) {
  const { t } = useTranslation('inbox');
  return (
    <span className={styles.dotted}>
      <Btn tail={false} disabled={unread === 0} disabledReason={none} onClick={onRead}>
        {t('allRead')}
      </Btn>
      {unread > 0 && (
        <i>
          <Diamond />
        </i>
      )}
    </span>
  );
}

function Updates({ tabs }: { tabs: ReactNode }) {
  const { t } = useTranslation(['inbox', 'common', 'settingsGroups', 'settingsItems']);
  const { status, mails: releases, read, checkedAt, sync, markRead } = useReleaseMail();
  const [checking, setChecking] = useState(false);
  const client = useQueryClient();
  const asks = (force: boolean) => ({
    queryKey: ['release-look'],
    queryFn: async () => {
      const { ok, offline } = await sync(force);
      if (!ok) throw new Error(t(offline ? 'noGithub' : 'notSaved'));
      return null;
    },
  });
  const look = useQuery({ ...asks(false), refetchOnWindowFocus: false });
  // A look on its way does not force agentd to ask GitHub.
  const lookNow = () => client.cancelQueries({ queryKey: ['release-look'] }).then(() => client.prefetchQuery(asks(true)));

  const lang = language();
  const mails = useMemo(() => releases.map((m): VersionNote => ({ ...m, note: readNote(m.body, m.name, lang) })), [releases, lang]);
  const unread = mails.filter((m) => !read.has(m.id));
  // The updater brings the newest version, whichever mail asks.
  const newest = mails.find((m) => m.newer);
  const loading = !look.isError && (look.isFetching || status === 'pending');

  // The updater's own dialog says what it found, asks and downloads.
  const update = () =>
    void getBridge().app.action('check_updates').catch((e: unknown) =>
      bridgeFailure(e).code === 'not_implemented' ? toast(t('settingsGroups:about.update.unsupported'), { severity: 'warning' }) : toast(t('updaterFailed'), { severity: 'danger' }));
  const check = () => {
    update();
    setChecking(true);
    void lookNow().then(() => setChecking(false));
  };
  const open = (url: string) =>
    void getBridge().open.url(url).catch(() =>
      toast(t('openFailed'), { severity: 'danger', action: { label: t('copyLink'), onClick: () => void getBridge().clipboard.writeText(url) } }));
  const markAsRead = (ids: string[]): void =>
    void markRead(ids, (e) =>
      toast(t('readFailed', { reason: explain(e).text }), { severity: 'danger', action: { label: t('common:actions.retry'), onClick: () => markAsRead(ids) } }));

  const issue = <ReadIssue q={{ ...look, dataUpdatedAt: checkedAt ? isoToMs(checkedAt) : 0 }} what={t('tabs.updates')} onRetry={lookNow} />;
  const foot = (
    <span className={styles.keys} data-g="listBtns">
      <AllRead unread={unread.length} none={t('noUnread')} onRead={() => markAsRead(unread.map((m) => m.id))} />
      <Btn variant="secondary" tail={false} loading={checking} onClick={check}>
        {t('check')}
      </Btn>
    </span>
  );
  const channel = (m: VersionNote) => t(`settingsItems:options.update_channel.${m.prerelease ? 'beta' : 'stable'}`);
  if (mails.length === 0)
    return (
      <Blank tabs={tabs} issue={issue} foot={foot}>
        {loading || look.isError ? <Skel rows={5} height={70} still={!loading} /> : <PageEmpty mark={<Icon name="mail" />} title={t('none.empty')} desc={t('none.emptyDesc')} />}
      </Blank>
    );
  return (
    <Box
      label={t('tabs.updates')}
      tabs={tabs}
      foot={foot}
      count={unread.length > 0 ? t('unread', { count: unread.length }) : t('caughtUp')}
      issue={issue}
      onRead={(id) => markAsRead([id])}
      items={mails.map((m) => ({
        key: m.tag,
        id: m.id,
        read: read.has(m.id),
        row: {
          title: m.note.title,
          sub: `${dayText(isoToMs(m.published_at))} · ${channel(m)}`,
          tag: m.current ? t('tag') : undefined,
          ...(m.note.count > 0 && { changes: { count: m.note.count, label: t('changes', { count: m.note.count }) } }),
        },
        detail: <Mail mail={m} channel={channel(m)} onOpen={open} />,
        action: (
          <>
            <Btn size="lg" variant={m === newest ? 'secondary' : 'ghost'} go onClick={() => open(m.url)}>
              {t('goGithub')}
            </Btn>
            {m === newest && (
              <Btn size="lg" variant="primary" onClick={update}>
                {t('download')}
              </Btn>
            )}
          </>
        ),
      }))}
    />
  );
}

/** A list with nothing in it: the tabs stay over the one sentence, or over the bones. */
function Blank({ tabs, issue, foot, children }: { tabs: ReactNode; issue: ReactNode; foot: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.page} data-page="inbox">
      {issue}
      <Deco />
      <div className={styles.col}>
        <Head tabs={tabs} count={null} />
        <div className={styles.none}>{children}</div>
      </div>
      <div className={styles.foot}>{foot}</div>
    </div>
  );
}

interface BoxItem {
  key: string;
  id: string;
  read: boolean;
  row: Omit<VersionMailProps, 'isNew' | 'newLabel' | 'selected' | 'onPress'>;
  detail: ReactNode;
  action: ReactNode;
}

interface BoxProps {
  label: string;
  items: readonly BoxItem[];
  tabs: ReactNode;
  foot: ReactNode;
  count: string;
  /** What the page's bar says of the last read. */
  issue: ReactNode;
  onRead: (id: string) => void;
}

/** The list, the open mail and the keys. The first mail is open until another is picked or linked to (`?sel=<tag>`). */
function Box({ label, items, tabs, foot, count, issue, onRead }: BoxProps) {
  const { t } = useTranslation('inbox');
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.mailIn, root, { autoplay: true });
  const turn = useGameClip(gameClips.mailContentIn, root);
  const link = usePageParams().get('sel');
  const [picked, setPicked] = useState(link);
  useEffect(() => {
    if (link) setPicked(link);
  }, [link]);
  const cur = items.find((m) => m.key === picked) ?? items[0]!;

  const markRead = useRef(onRead);
  markRead.current = onRead;
  const isRead = useRef(false);
  isRead.current = cur.read;
  const shown = useRef(cur.id);
  useEffect(() => {
    if (!isRead.current) markRead.current(cur.id);
    list.current?.querySelector('[data-on]')?.scrollIntoView({ block: 'nearest' });
    if (shown.current === cur.id) return;
    shown.current = cur.id;
    turn.rest();
    void turn.play();
  }, [cur.id, turn]);

  // Up and down open the next mail from anywhere on the page but the mail's own text, which they scroll.
  const step = useRef((_: 1 | -1) => {});
  step.current = (by) => {
    const next = items[items.indexOf(cur) + by];
    if (!next) return;
    setPicked(next.key);
    list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.key)}"] button`)?.focus();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || pageKeysOff(e)) return;
      if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || (e.target instanceof Element && e.target.closest('[data-mail-text]'))) return;
      e.preventDefault();
      step.current(e.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div ref={root} className={styles.page} data-page="inbox">
      {issue}
      <Deco />
      <div className={styles.main}>
        <section className={styles.col} aria-label={label}>
          <Head tabs={tabs} count={count} />
          <div ref={list} className={styles.list} data-g="list">
            {items.map((m, i) => (
              <Cell key={m.key} i={i} tag={m.key}>
                <VersionMail {...m.row} isNew={!m.read} newLabel={t('new')} selected={m === cur} onPress={() => setPicked(m.key)} />
              </Cell>
            ))}
          </div>
        </section>
        {cur.detail}
      </div>
      <div className={styles.foot}>
        {foot}
        <span className={styles.keys} data-g="action">
          {cur.action}
        </span>
      </div>
    </div>
  );
}

/** A row's place, sliding in after the one above it. */
function Cell({ i, tag, children }: { i: number; tag: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const clip = useMemo(() => delayClip(gameClips.mailCellIn, Math.min(i, CELLS) * CELL_STEP_MS), [i]);
  useGameClip(clip, ref, { autoplay: true });
  return (
    <div ref={ref} data-g="cell" data-row={tag}>
      {children}
    </div>
  );
}

function Deco() {
  return (
    <>
      <span className={styles.paper}>
        <Ground tone="paper" />
      </span>
      <i className={styles.logo} aria-hidden="true" />
      <i className={styles.contour} data-g="deco" aria-hidden="true" />
    </>
  );
}
