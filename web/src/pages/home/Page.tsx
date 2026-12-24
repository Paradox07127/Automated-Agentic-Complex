// 主页：手表菜单。
import { canReadAgain } from '../../domain/errorText';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type AgentdConnection, type DesktopState } from '../../bridge';
import { useDiagState } from '../../data/diag';
import { useMemory } from '../../data/memory';
import { useMessages } from '../../data/messages';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { useCodex, useReleaseMail, useUnreadNotices } from '../../data/releaseMail';
import { useRoster } from '../../data/roster';
import { useSavedSettings } from '../../data/settings';
import { gameClips } from '../../design/gameClips.generated';
import { localMidnight, sortPending, unhidden, versionOf, type WireDiagState } from '../../domain';
import { DAY, isoToMs } from '../../domain/units';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { doingWord, stateWord } from '../../features/character/labels';
import { noticeText, openHelp } from '../../features/help';
import i18next, { language } from '../../i18n';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { failedOp, look, openQuickInput, quiet, quietEnd, stopSpeech, toggleLive } from '../../shell/desktopOps';
import { OPEN_PALETTE } from '../../shell/Layout';
import { pageTitle, navigate as go, type PageId } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { useVisibleRoutes } from '../../shell/registry';
import { routeBlock } from '../../shell/switches';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn, Dialog, fxCalm, useGameClip } from '../../ui';
import { CharCard, CloseKey, NewsBanner, TopIcon, WatchKey, type NewsItem } from '../../ui/game';
import { useNow } from '../../shell/clock';
import { isExpired } from '../../features/approval';
import { useOverview, type OverviewSnapshot } from '../../data/overview';
import { useOverviewActions } from '../../features/approval/useOverviewActions';
import { failed } from '../character/operatorScene';
import { useLook } from '../../features/character/useLook';
import { noteTitle } from '../inbox/notes';
import { dayText } from '../inbox/when';
import { isCandidate } from '../memory/model';
import { toast } from '../../shell/toast';
import { dealCards } from '../../surfaces/desktop/cards/deal';
import { ConfigErrorBar } from '../settings/ConfigErrorBar';
import { BottomBar, Counters, LiveCharMeta } from './Cards';
import { Disc } from './Disc';
import { at, BANNER, CARD, CLOSE, COUNTERS, KEY_SHIFT, LEFT_KEYS, QUIT, STAGE, STATUS, TOP_ICONS, type Box } from './geometry';
import { RightList, type ListKey } from './RightList';
import { RIGHT, rightBlock, type ActId } from './rightKeys';
import { Contours, Floor } from './Terrain';
import { Status, type Conn } from './Top';
import { Backdrop, Logo, Rings } from './Rings';
import { useFit } from './useFit';
import { Sway, useAttended } from './watchMotion';
import styles from './Home.module.css';

/** Page keys with their routes' icons. A key shows while its page is offered (devOnly in 开发者模式); a page whose plug-in is off is locked and opens its switch, 任务 its own page. */
const LEFT: readonly string[] = ['character', 'chat', 'memory', 'tasks'];
/** The watch's CharInfo, Activity, Gacha and Purchase keys, top to bottom. */
const LEFT_G = ['charInfo', 'activity', 'gacha', 'purchase'] as const;
/** The game's icon each page's key wears where the app has the game's sprites. */
const GLYPH = { character: 'charinfo', chat: 'sns', memory: 'wiki', tasks: 'mission' } as const;

/** 显示 on her card while she is hidden: its bottom right corner, over the chevron and clear of the line saying what she
 *  does; a longer word grows leftward. */
const SHOW: Box = { left: CARD.left + CARD.width - 6 - 64, top: CARD.top + CARD.height - 6 - 24, width: 64, height: 24 };

/** Room kept clear round the stage: the tipped face and the slabs' walls and shadows reach about this far past it. */
const FIT_PAD = 28;

/** A layer `px` toward the viewer: the game's node depth ×−0.5 (keys −80, top icons −114, card −86.4, bar and map −24). */
const z = (px: number): CSSProperties => ({ transform: `translateZ(${px}px)` });

/** The fit's lower bound: at this scale the keys' 12px names, the stage's smallest text, render about 11px on the tipped face. */
const K_MIN = 0.925;

/** The least room the fit's lower bound leaves at the stage's sides: what a 900 px wide window has at K_MIN. Above and below it
 *  keeps FIT_PAD, so 关闭 stays clear of the window's drag strip along the top. */
const K_MIN_EDGE = 6;

const ACTS: Record<Exclude<ActId, 'quiet' | 'live'>, () => void> = {
  search: () => window.dispatchEvent(new Event(OPEN_PALETTE)),
  look: () => void look(),
  stopSpeech: () => void stopSpeech(),
  cards: () => void dealCards().catch(failedOp(i18next.t('surfaces:ring.goPlay'))),
};

/** What a read and the shell's connection say of 后台, for the status row. */
function connOf(connection: AgentdConnection | null, { data, isError }: { data: unknown; isError: boolean }): Conn {
  if (connection === 'unauthorized') return 'refused';
  if (connection === 'offline') return 'lost';
  if (data === undefined) return isError ? 'failed' : 'loading';
  return isError ? 'stale' : 'ok';
}

function reminderTime(due: number, now: number): string {
  const days = Math.round((localMidnight(due) - localMidnight(now)) / DAY);
  if (days === 0) return formatClock(due);
  if (days === 1) return i18next.t('overview:load.tomorrow', { time: formatClock(due) });
  const d = new Date(due);
  return `${d.getMonth() + 1}/${d.getDate()} ${formatClock(due)}`;
}

const nextReminder = (rs: OverviewSnapshot['reminders'], now: number): OverviewSnapshot['reminders'][number] | null =>
  rs.filter((r) => r.due_at > now).sort((a, b) => a.due_at - b.due_at)[0] ?? null;

/** The foreground app she reads, what her body does, and her mood. */
const doingOf = (s: WireDiagState) => ({ app: s.context?.window?.app ?? null, activity: s.behavior?.running[0]?.type ?? s.body?.activity, mood: s.character_state?.labels?.mood });

export function HomePage() {
  const { t } = useTranslation(['home', 'common', 'character', 'surfaces']);
  const { still } = useDemo();
  const plugins = usePlugins();
  const routes = useVisibleRoutes();
  const routeOf = (id: string) => routes.find((r) => r.id === id);
  // As the command bar's page menu.
  const listed = (id: string) => {
    const r = routeOf(id);
    return r && r.nav !== false ? r : undefined;
  };
  // The disc's items and the bottom card.
  const today = routeOf('overview');
  const [fit, k] = useFit<HTMLDivElement>(STAGE.w, STAGE.h, FIT_PAD, K_MIN, K_MIN_EDGE);
  const hud = useRef<HTMLDivElement>(null);
  const watchIn = useGameClip(gameClips.watchIn, hud, { autoplay: true });
  const [entered, setEntered] = useState(false);
  const attended = useAttended();
  const tilt = useRef<HTMLDivElement>(null);
  const dev = useDevMode();
  // Each widget reads only from the plug-in(s) that own its data.
  const todayOn = plugins.daily_brief;
  const pendingOn = plugins.personal_agent || plugins.coding_sessions || plugins.external_access;
  const remindersOn = plugins.personal_agent || plugins.external_access || todayOn;
  const deliveriesOn = plugins.personal_agent;
  const snapshotOn = pendingOn || todayOn;
  const { q, data: snap } = useOverview(snapshotOn);
  // The shell reads it again when quiet, 开会 or the pause changes.
  const nowQ = useDiagState({ refetchInterval: 60_000, select: doingOf });
  const now = useNow();
  const act = useOverviewActions(() => void q.refetch());
  const [quitting, setQuitting] = useState(false);
  const [quitBusy, setQuitBusy] = useState(false);
  const closeQuit = () => {
    setQuitting(false);
    setQuitBusy(false);
  };
  const confirmQuit = () => {
    setQuitBusy(true);
    void getBridge()
      .app.action('quit')
      .catch(() => {
        setQuitBusy(false);
        toast(t('page.quit.failed'), { severity: 'danger' });
      });
  };
  // 记忆's red dot, 档案's 待确认 count: the memory page's own read, so either page fills the other's cache.
  const facts = useMemory({ enabled: plugins.light_ai });
  const pending = useMemo(
    () => sortPending(snap.pending.filter((p) => !p.resolved && !act.decided[versionOf(p)])).filter((p) => !isExpired(p, now, snap.now)),
    [snap, now, act.decided],
  );
  const shell = useRuntimeSnapshot();
  const conn = connOf(shell?.agentd_connection ?? null, snapshotOn ? q : { data: shell ?? undefined, isError: false });

  useEffect(() => {
    let alive = true;
    void watchIn.finished.then(() => {
      if (!alive) return;
      // A finished clip still holds each node's opacity, and Chromium flattens the 3D under a held opacity: the keys'
      // raised faces would drop onto their plates.
      watchIn.settle();
      setEntered(true);
    });
    return () => {
      alive = false;
    };
  }, [watchIn]);

  const [desk, setDesk] = useState<DesktopState | null>(null);
  useEffect(() => getBridge().desktop.onState(setDesk), []);
  const quietOn = desk?.quiet === true;
  const liveOn = desk?.live?.on === true || desk?.live?.phase === 'starting';
  // A disabled read still returns what it cached while 档案 was on.
  const asks = plugins.light_ai ? (facts.data?.facts.filter(isCandidate).length ?? 0) : 0;

  // The watch's keys, banner, card and bar are built again only when what they show changes, not on each minute of `now`.
  const leftKeys = useMemo(() => {
    const left = LEFT.flatMap((id): ListKey[] => {
      const r = listed(id);
      const closed = r && routeBlock(r, plugins);
      if (!r?.icon) return [];
      const base = { id, icon: r.icon, title: pageTitle(r.id), hotkey: r.hotkey, dot: id === 'memory' && asks > 0 ? t('page.factsDot', { count: asks }) : undefined };
      if (!closed) return [{ ...base, dormant: undefined, onClick: () => go({ page: id as PageId }) }];
      // 任务 with 派发任务与定时任务 off and 每日简报 on: today's runs are on 每日简报.
      if (id === 'tasks' && todayOn) return [{ ...base, dormant: undefined, onClick: () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) }];
      // The tasks page says why it is off and carries the switch.
      if (id === 'tasks') return [{ ...base, dormant: closed.reason, onClick: () => go({ page: 'tasks' }) }];
      return [{ ...base, dormant: closed.reason, onClick: () => go(closed.to) }];
    });
    return (
      <div className={styles.layer} style={z(40)} role="group" aria-label={t('page.mainPages')} data-guide="home-pages" data-guide-fit="">
        {left.map((t, i) => {
          const k = LEFT_KEYS[i]!;
          return <WatchKey key={t.id} box={k.box} pts={k.pts} mid={k.mid} big shift={KEY_SHIFT} plate={(i + 1) as 1 | 2 | 3 | 4} glyph={GLYPH[t.id as keyof typeof GLYPH]} icon={t.icon} title={t.title} hotkey={t.hotkey} dormant={t.dormant} dot={t.dot} g={LEFT_G[i]} onClick={t.onClick} />;
        })}
      </div>
    );
    // `listed` reads `routes`.
  }, [routes, plugins, todayOn, asks, t]);
  const right = useMemo(() => {
    return RIGHT.flatMap((k): ListKey[] => {
      const { to } = k;
      if ((k.dev && !dev) || (to && !listed(to.page)) || rightBlock(k, plugins)) return [];
      const base = { id: k.id, icon: k.icon, title: k.title, hotkey: k.hotkey };
      if (k.act === 'quiet') {
        const title = quietOn ? t('surfaces:ring.quietEnd') : k.title;
        return [{ ...base, title, onClick: () => void (quietOn ? quietEnd(title) : quiet()) }];
      }
      if (k.act === 'live') return [{ ...base, title: liveOn ? t('surfaces:ring.stopShare') : k.title, onClick: () => void toggleLive(liveOn) }];
      if (k.act) return [{ ...base, onClick: ACTS[k.act] }];
      return [{ ...base, onClick: () => to && go(to) }];
    });
  }, [routes, plugins, dev, quietOn, liveOn, t]);
  const rightKeys = useMemo(() => <RightList keys={right} scale={k} style={z(40)} />, [right, k]);
  const next = remindersOn && q.data ? nextReminder(snap.reminders, now) : null;
  const t0 = localMidnight(now);
  const delivered = deliveriesOn && q.data ? snap.deliveries.filter((d) => !d.redacted && d.produced_at >= t0).sort((a, b) => b.produced_at - a.produced_at)[0] : undefined;
  // A key taking focus out of the window would scroll the page itself; the list scrolls it in.
  const keepPut = (e: UIEvent<HTMLDivElement>) => e.currentTarget.scrollTo(0, 0);
  // The face turns up to a degree toward the pointer, like a watch held in the hand.
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const el = tilt.current;
    if (!el || fxCalm()) return;
    const r = e.currentTarget.getBoundingClientRect();
    el.dataset.follow = '';
    el.style.setProperty('--tilt-y', `${((e.clientX - r.left) / r.width) * 2 - 1}deg`);
    el.style.setProperty('--tilt-x', `${(((e.clientY - r.top) / r.height) * 2 - 1) * -0.7}deg`);
  };
  const onLeave = () => {
    const el = tilt.current;
    if (!el) return;
    delete el.dataset.follow;
    el.style.setProperty('--tilt-y', '0deg');
    el.style.setProperty('--tilt-x', '0deg');
  };
  const character = routeOf('character');
  const worn = useLook().id;
  const roster = useRoster();
  const who = roster.data?.find((c) => c.active);
  const outfit = who?.appearances.find((a) => a.id === worn)?.name ?? null;
  const settings = routeOf('settings');
  const inbox = routeOf('inbox');
  const unreadNotices = useUnreadNotices();
  const notices = unreadNotices.length;
  const { mails: releases, read, unread: mails, sync } = useReleaseMail();
  const { sync: syncNotices } = useCodex();
  const messages = useMessages().data?.filter((m) => m.unread).length ?? 0;
  const letters = messages + mails;
  const nextAt = next ? reminderTime(next.due_at, now) : null;
  // With neither, the banner names the newest unread notice and mail.
  const notice = unreadNotices[0];
  const mail = releases.find((m) => !read.has(m.id));
  const mailTitle = mail && noteTitle(mail.body, mail.name, language());
  const banner = useMemo(() => {
    const news: NewsItem[] = [
      ...(next && nextAt ? [{ kind: t('page.news.reminder'), title: next.title, at: nextAt, go: () => go(resolveWorkRoute(plugins, { kind: 'reminders' })) }] : []),
      ...(delivered ? [{ kind: t('page.news.delivery'), title: delivered.title, at: formatClock(delivered.produced_at), go: () => go({ page: 'tasks', sel: delivered.task_id }) }] : []),
    ];
    if (news.length === 0) {
      if (notice) news.push({ kind: t('common:nav.notice'), title: noticeText(notice).title, at: dayText(new Date(`${notice.date}T00:00`).getTime()), go: () => openHelp({ tab: 'notice', noticeId: notice.id }) });
      if (inbox && mail && mailTitle) news.push({ kind: pageTitle(inbox.id), title: mailTitle, at: dayText(isoToMs(mail.published_at)), go: () => go({ page: 'inbox', sel: mail.tag }) });
    }
    return <NewsBanner box={BANNER} items={news} />;
  }, [next, nextAt, delivered, notice, mail, mailTitle, inbox, plugins, t]);
  // New versions' mails and notices are fetched once a visit, and only while 自动检查更新 is on.
  const saved = useSavedSettings();
  // The cached settings of an earlier visit may predate its being turned off.
  const lookForUpdates = saved.isSuccess && saved.isFetchedAfterMount && saved.data.update === true;
  useEffect(() => {
    if (!lookForUpdates) return;
    // agentd not answering leaves what is saved; 信箱 says so.
    void sync(false).catch(() => {});
    void syncNotices().catch(() => {});
  }, [lookForUpdates, sync, syncNotices]);
  // agentd keeps her body's state while the shell hides her.
  const hidden = shell?.visibility.hidden === true;
  const { app, activity, mood } = nowQ.data ?? {};
  const acting = hidden ? t('status.process.hidden') : doingWord(activity);
  const doing = [app ? t('page.currentApp', { app: unhidden(app) }) : null, acting].filter(Boolean).join(' │ ');
  const herNow = [acting, mood ? t('page.mood', { mood: stateWord('mood', mood) }) : null].filter(Boolean).join(' │ ') || null;
  const card = useMemo(
    () =>
      character && (
        <CharCard
          box={CARD}
          name={who?.name ?? pageTitle(character.id)}
          en={false}
          head={who?.head ?? null}
          cover={who?.card}
          doing={doing}
          meta={<LiveCharMeta outfit={outfit} />}
          onClick={() => go({ page: 'character', ...(who && { pane: 'persona' }) })}
        />
      ),
    [character, who?.name, who?.head, who?.card, doing, outfit],
  );
  const bar = useMemo(() => {
    // As the 对话 key: locked while every chat plug-in is off, and then it opens the first one's switch.
    const chat = routeOf('chat');
    const chatOff = chat && routeBlock(chat, plugins);
    const talk = { icon: 'send', title: t('right.quickInput'), dormant: chatOff?.reason, onClick: () => (chatOff ? go(chatOff.to) : void openQuickInput()) } as const;
    return <BottomBar left={talk} right={today && { icon: 'grid', title: pageTitle(today.id), onClick: () => go({ page: 'overview' }) }} />;
    // `routeOf` reads `routes`.
  }, [routes, plugins, today, t]);

  return (
    <div ref={fit} className={styles.page} data-page="home" onPointerMove={onMove} onPointerLeave={onLeave} onScroll={keepPut}>
      <div className={styles.stage} style={{ '--k': k, width: STAGE.w, height: STAGE.h } as CSSProperties}>
          <div ref={tilt} className={styles.tilt} data-tilt="">
          <div ref={hud} className={styles.hud} data-hud="" data-g="watch">
            <Floor />
            <Backdrop />
            <div className={styles.map} data-g="map" aria-hidden="true">
              <Contours />
            </div>
            <Rings />
            <Logo />
            <div className={styles.layer} style={z(57)}>
            {settings && <TopIcon box={TOP_ICONS[0]} icon="settings" label={pageTitle(settings.id)} g="topBtn1" onClick={() => go({ page: 'settings' })} />}
            <span className={styles.guideFit} data-guide="home-notice" data-guide-fit="">
              <TopIcon box={TOP_ICONS[1]} icon="bell" label={notices > 0 ? t('page.noticeDot', { name: t('common:nav.notice'), count: notices }) : t('common:nav.notice')} dot={notices > 0} g="topBtn3" onClick={() => openHelp({ tab: 'notice' })} />
            </span>
            {inbox && <TopIcon box={TOP_ICONS[2]} icon="mail" label={letters > 0 ? t('page.mailDot', { name: pageTitle(inbox.id), count: letters }) : pageTitle(inbox.id)} dot={letters > 0} g="topBtn4" onClick={() => go({ page: 'inbox', ...(messages === 0 && mails > 0 && { tab: 'updates' }) })} />}
            </div>
            {shell?.config_error == null && (
            <div className={styles.layer} style={z(12)}>
            <Disc
              title={pendingOn ? t('common:status.pending') : t('page.now')}
              her={herNow}
              urgent={!pendingOn ? [] : q.data || !q.isError ? pending : null}
              act={act}
              go={go}
              onRetry={canReadAgain(q.error) ? () => void q.refetch() : null}
            />
            </div>
            )}
            {leftKeys}
            {rightKeys}
            <div className={styles.layer} style={z(40)}>
              {banner}
            </div>
            {character && (
              <div className={styles.layer} style={z(43)}>
              {card}
              </div>
            )}
            {character && hidden && (
              // Over the card's face, which a hover lifts 12 px.
              <div className={styles.layer} style={z(56)}>
                <span className={styles.show} style={at(SHOW)}>
                  <Btn variant="primary" size="xs" label={t('character:name.show')} onClick={() => void getBridge().avatar.setVisible(true).catch(failed(t('character:name.show'), toast))}>
                    {t('page.show')}
                  </Btn>
                </span>
              </div>
            )}
            <div className={styles.layer} style={z(12)}>
            {bar}
            </div>
            <Counters box={COUNTERS} />
            <CloseKey box={QUIT} icon="power" danger label={t('common:actions.quitAgenticComplex')} onClick={() => setQuitting(true)} />
            <CloseKey box={CLOSE} />
            <Status box={STATUS} conn={conn} />
            {entered && !still && <Sway root={hud} on={attended} />}
          </div>
          </div>
      </div>
      {(shell?.config_error ?? shell?.config_broke) != null && (
        <div className={shell?.config_error == null ? `${styles.configError} ${styles.configBroke}` : styles.configError}>
          <ConfigErrorBar />
        </div>
      )}
      <Dialog
        open={quitting}
        danger
        title={t('common:actions.quitAgenticComplex')}
        onClose={closeQuit}
        footer={
          <>
            <Btn variant="secondary" tail="close" disabled={quitBusy} onClick={closeQuit}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn variant="danger" tail="power" loading={quitBusy} onClick={confirmQuit}>
              {t('page.quit.confirm')}
            </Btn>
          </>
        }
      >
        {t('page.quit.body')}
      </Dialog>
    </div>
  );
}
