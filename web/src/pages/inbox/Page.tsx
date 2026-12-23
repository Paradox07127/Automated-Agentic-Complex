// 信箱: the game's mailbox with each version of the app as one mail, its notes read from GitHub's releases.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { useReleaseMail } from '../../data/releaseMail';
import { gameClips } from '../../design/gameClips.generated';
import { bridgeFailure, callErrorText } from '../../domain/errorText';
import { isoToMs } from '../../domain/units';
import { language } from '../../i18n';
import { useDemo } from '../../shell/demo';
import { usePageParams } from '../../shell/feedback';
import { useToast } from '../../shell/toast';
import { Btn, delayClip, Empty, pageKeysOff, Skel, useGameClip } from '../../ui';
import { Diamond, Ground, VersionMail } from '../../ui/game';
import { Mail, type VersionNote } from './Mail';
import { readNote } from './notes';
import { dayText, timeText } from './when';
import styles from './Page.module.css';

/** Why the last look for new mails brought none: GitHub out of reach, or 后台 not answering. */
type Trouble = 'offline' | 'down';

/** The rows come in this long after one another; those past the first screen come with its last. */
const CELL_STEP_MS = 33;
const CELLS = 10;

export function InboxPage() {
  const { t } = useTranslation(['inbox', 'common', 'settingsGroups']);
  const { state } = useDemo();
  const toast = useToast();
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
  const mails = useMemo(() => (state ? [] : releases).map((m): VersionNote => ({ ...m, note: readNote(m.body, m.name, lang) })), [state, releases, lang]);
  const unread = mails.filter((m) => !read.has(m.id));
  const why = state === 'error' ? 'offline' : trouble;
  const loading = state === 'loading' || (!state && !why && (busy || status === 'pending'));

  // The updater's own dialog says what it found, asks and downloads.
  const update = () =>
    void getBridge().app.action('check_updates').catch((e: unknown) =>
      toast(bridgeFailure(e).code === 'not_implemented' ? t('settingsGroups:about.update.unsupported') : t('updaterFailed'), { severity: 'warning' }));
  const check = () => {
    update();
    setChecking(true);
    void look(true).then((why) => {
      setChecking(false);
      // With no mail the page itself says why.
      if (why && mails.length > 0) toast(t(`checkFailed.${why}`), { severity: 'warning' });
    });
  };
  const open = (url: string) =>
    void getBridge().open.url(url).catch(() =>
      toast(t('openFailed'), { severity: 'warning', action: { label: t('copyLink'), onClick: () => void getBridge().clipboard.writeText(url) } }));
  const markAsRead = (ids: string[]): void =>
    void markRead(ids, (e) =>
      toast(t('readFailed', { reason: callErrorText(e) }), { severity: 'warning', action: { label: t('common:actions.retry'), onClick: () => markAsRead(ids) } }));

  const foot = (
    <span className={styles.keys} data-g="listBtns">
      <span className={styles.dotted}>
        <Btn tail={false} disabled={unread.length === 0} disabledReason={t('noUnread')} onClick={() => markAsRead(unread.map((m) => m.id))}>
          {t('allRead')}
        </Btn>
        {unread.length > 0 && (
          <i>
            <Diamond />
          </i>
        )}
      </span>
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
        foot={foot}
        count={unread.length > 0 ? t('unread', { count: unread.length }) : t('caughtUp')}
        stale={why && checkedAt ? t(`stale.${why}`, { time: timeText(isoToMs(checkedAt)) }) : null}
        onRead={(id) => markAsRead([id])}
        onOpen={open}
        onDownload={update}
      />
    );
  return (
    <div className={styles.page} data-page="inbox">
      <Deco />
      <div className={styles.none}>
        {loading ? (
          <Skel rows={5} height={70} />
        ) : why ? (
          <Empty
            icon="mail"
            title={t(`none.${why}`)}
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
      <div className={styles.foot}>{foot}</div>
      <Tail />
    </div>
  );
}

interface BoxProps {
  mails: readonly VersionNote[];
  read: ReadonlySet<string>;
  /** The keys at the foot's left end. */
  foot: ReactNode;
  count: string;
  /** How old the mails are, while new ones cannot be fetched. */
  stale: string | null;
  onRead: (id: string) => void;
  onOpen: (url: string) => void;
  onDownload: () => void;
}

/** The list, the open mail and the keys. The first mail is open until another is picked or linked to (`?sel=<tag>`). */
function Box({ mails, read, foot, count, stale, onRead, onOpen, onDownload }: BoxProps) {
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
        <section className={styles.col} aria-label={t('list')}>
          <header className={styles.hd} data-g="title">
            <h2>{t('list')}</h2>
            <span role="status">{count}</span>
          </header>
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
                  count={m.note.count}
                  countLabel={t('changes', { count: m.note.count })}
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

/** The mailbox's ground marks: the Endfield mark under the top, the contour map at the lower left. */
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

/** The line and marks along the page's bottom edge. */
const Tail = () => <div className={styles.tail} data-g="deco" aria-hidden="true" />;
