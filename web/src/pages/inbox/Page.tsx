import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { readMessages, useMessages } from '../../data/messages';
import { useReleaseMail } from '../../data/releaseMail';
import { gameClips } from '../../design/gameClips.generated';
import { bridgeFailure, callErrorText } from '../../domain/errorText';
import { isoToMs } from '../../domain/units';
import { language } from '../../i18n';
import { usePageParams } from '../../shell/feedback';
import { navigate } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Btn, delayClip, Empty, pageKeysOff, Skel, useGameClip } from '../../ui';
import { Diamond, Ground, VersionMail, WikiTabs } from '../../ui/game';
import { Mail, type VersionNote } from './Mail';
import { readNote } from './notes';
import { dayText, timeText } from './when';
import styles from './Page.module.css';

/** Why the last look for new mails brought none: GitHub out of reach, or 后台 not answering. */
type Trouble = 'offline' | 'down';

/** The rows come in this long after one another; those past the first screen come with its last. */
const CELL_STEP_MS = 33;
const CELLS = 10;

type Tab = 'messages' | 'updates';

export function InboxPage() {
  const { t } = useTranslation('inbox');
  const q = usePageParams();
  const linked: Tab = q.get('tab') === 'updates' || q.has('sel') ? 'updates' : 'messages';
  const [tab, setTab] = useState(linked);
  useEffect(() => setTab(linked), [q, linked]);
  const inbox = useMessages();
  const updates = useReleaseMail().unread;
  const messages = inbox.messages?.filter((m) => m.unread).length ?? 0;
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

function Messages({ tabs, inbox: { messages, failed }, unread }: { tabs: ReactNode; inbox: ReturnType<typeof useMessages>; unread: number }) {
  const { t } = useTranslation(['inbox', 'common']);
  const root = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.mailIn, root, { autoplay: true });
  const read = (which: Parameters<typeof readMessages>[0]): void =>
    void readMessages(which).then(
      (to) => to && navigate(to),
      (e: unknown) => toast(t('readFailed', { reason: callErrorText(e) }), { severity: 'danger', action: { label: t('common:actions.retry'), onClick: () => read(which) } }),
    );
  return (
    <div ref={root} className={styles.page} data-page="inbox">
      <Deco />
      <section className={styles.col} aria-label={t('tabs.messages')}>
        <Head tabs={tabs} count={messages && messages.length > 0 ? (unread > 0 ? t('unreadMessage', { count: unread }) : t('caughtUp')) : null} />
        {messages && messages.length > 0 ? (
          <div className={styles.list} data-g="list">
            {messages.map((m, i) => (
              <Cell key={m.id} i={i} tag={m.id}>
                <VersionMail title={m.text} sub={timeText(m.at * 1000)} isNew={m.unread} newLabel={t('new')} selected={false} onPress={() => read({ id: m.id })} />
              </Cell>
            ))}
          </div>
        ) : (
          <div className={styles.none}>{messages || failed ? <Empty icon="bell" title={t(messages ? 'none.noMessages' : 'none.messagesDown')} /> : <Skel rows={5} height={70} />}</div>
        )}
      </section>
      <div className={styles.foot}>
        <span className={styles.keys} data-g="listBtns">
          <AllRead unread={unread} none={t('noUnreadMessage')} onRead={() => read({ all: true })} />
        </span>
      </div>
      <Tail />
    </div>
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
  const { t } = useTranslation(['inbox', 'common', 'settingsGroups']);
  const { status, mails: releases, read, checkedAt, sync, markRead } = useReleaseMail();
  const [busy, setBusy] = useState(true);
  const [checking, setChecking] = useState(false);
  const [trouble, setTrouble] = useState<Trouble | null>(null);

  const look = useCallback(async (force: boolean) => {
    setBusy(true);
    let why: Trouble | null;
    try {
      why = (await sync(force)).ok ? null : 'offline';
    } catch {
      why = 'down';
    }
    setTrouble(why);
    setBusy(false);
    return why;
  }, [sync]);
  useEffect(() => void look(false), [look]);

  const lang = language();
  const mails = useMemo(() => releases.map((m): VersionNote => ({ ...m, note: readNote(m.body, m.name, lang) })), [releases, lang]);
  const unread = mails.filter((m) => !read.has(m.id));
  const loading = !trouble && (busy || status === 'pending');

  // The updater's own dialog says what it found, asks and downloads.
  const update = () =>
    void getBridge().app.action('check_updates').catch((e: unknown) =>
      bridgeFailure(e).code === 'not_implemented' ? toast(t('settingsGroups:about.update.unsupported'), { severity: 'warning' }) : toast(t('updaterFailed'), { severity: 'danger' }));
  const check = () => {
    update();
    setChecking(true);
    void look(true).then((why) => {
      setChecking(false);
      // With no mail the page itself says why.
      if (why && mails.length > 0) toast(t(`checkFailed.${why}`), { severity: 'danger' });
    });
  };
  const open = (url: string) =>
    void getBridge().open.url(url).catch(() =>
      toast(t('openFailed'), { severity: 'danger', action: { label: t('copyLink'), onClick: () => void getBridge().clipboard.writeText(url) } }));
  const markAsRead = (ids: string[]): void =>
    void markRead(ids, (e) =>
      toast(t('readFailed', { reason: callErrorText(e) }), { severity: 'danger', action: { label: t('common:actions.retry'), onClick: () => markAsRead(ids) } }));

  const foot = (
    <span className={styles.keys} data-g="listBtns">
      <AllRead unread={unread.length} none={t('noUnread')} onRead={() => markAsRead(unread.map((m) => m.id))} />
      <Btn variant="secondary" tail={false} loading={checking} onClick={check}>
        {t('check')}
      </Btn>
    </span>
  );
  if (mails.length > 0)
    return (
      <Box
        mails={mails}
        read={read}
        tabs={tabs}
        foot={foot}
        count={unread.length > 0 ? t('unread', { count: unread.length }) : t('caughtUp')}
        stale={trouble && checkedAt ? t(`stale.${trouble}`, { time: timeText(isoToMs(checkedAt)) }) : null}
        onRead={(id) => markAsRead([id])}
        onOpen={open}
        onDownload={update}
      />
    );
  return (
    <div className={styles.page} data-page="inbox">
      <Deco />
      <div className={styles.col}>
        <Head tabs={tabs} count={null} />
        <div className={styles.none}>
          {loading ? (
            <Skel rows={5} height={70} />
          ) : trouble ? (
            <Empty
              icon="mail"
              title={t(`none.${trouble}`)}
              action={
                <Btn loading={busy} onClick={() => void look(true)}>
                  {t('common:actions.retry')}
                </Btn>
              }
            />
          ) : (
            <Empty icon="mail" title={t('none.empty')} />
          )}
        </div>
      </div>
      <div className={styles.foot}>{foot}</div>
      <Tail />
    </div>
  );
}

interface BoxProps {
  mails: readonly VersionNote[];
  read: ReadonlySet<string>;
  tabs: ReactNode;
  foot: ReactNode;
  count: string;
  /** How old the mails are, while new ones cannot be fetched. */
  stale: string | null;
  onRead: (id: string) => void;
  onOpen: (url: string) => void;
  onDownload: () => void;
}

/** The list, the open mail and the keys. The first mail is open until another is picked or linked to (`?sel=<tag>`). */
function Box({ mails, read, tabs, foot, count, stale, onRead, onOpen, onDownload }: BoxProps) {
  const { t } = useTranslation(['inbox', 'settingsItems']);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.mailIn, root, { autoplay: true });
  const turn = useGameClip(gameClips.mailContentIn, root);
  const link = usePageParams().get('sel');
  const [picked, setPicked] = useState(link);
  useEffect(() => {
    if (link) setPicked(link);
  }, [link]);
  const cur = mails.find((m) => m.tag === picked) ?? mails[0]!;

  const markRead = useRef(onRead);
  markRead.current = onRead;
  const isRead = useRef(false);
  isRead.current = read.has(cur.id);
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
    const next = mails[mails.indexOf(cur) + by];
    if (!next) return;
    setPicked(next.tag);
    list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.tag)}"] button`)?.focus();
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

  const channel = (m: VersionNote) => t(`settingsItems:options.update_channel.${m.prerelease ? 'beta' : 'stable'}`);
  return (
    <div ref={root} className={styles.page} data-page="inbox">
      <Deco />
      <div className={styles.main}>
        <section className={styles.col} aria-label={t('tabs.updates')}>
          <Head tabs={tabs} count={count} />
          {stale && (
            <p className={styles.stale} role="status">
              {stale}
            </p>
          )}
          <div ref={list} className={styles.list} data-g="list">
            {mails.map((m, i) => (
              <Cell key={m.tag} i={i} tag={m.tag}>
                <VersionMail
                  title={m.note.title}
                  sub={`${dayText(isoToMs(m.published_at))} · ${channel(m)}`}
                  tag={m.current ? t('tag') : undefined}
                  changes={{ count: m.note.count, label: t('changes', { count: m.note.count }) }}
                  isNew={!read.has(m.id)}
                  newLabel={t('new')}
                  selected={m === cur}
                  onPress={() => setPicked(m.tag)}
                />
              </Cell>
            ))}
          </div>
        </section>
        <Mail mail={cur} channel={channel(cur)} onOpen={onOpen} />
      </div>
      <div className={styles.foot}>
        {foot}
        <span className={styles.keys} data-g="action">
          <Btn size="lg" variant={cur.newer ? 'secondary' : 'ghost'} go onClick={() => onOpen(cur.url)}>
            {t('goGithub')}
          </Btn>
          {cur.newer && (
            <Btn size="lg" variant="primary" onClick={onDownload}>
              {t('download')}
            </Btn>
          )}
        </span>
      </div>
      <Tail />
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

const Tail = () => <div className={styles.tail} data-g="deco" aria-hidden="true" />;
