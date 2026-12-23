// 主页：手表菜单（watchpanel_pc）。中间是她的状态、要你批准的第一件事和待处理计数，左边四个大键是主要页面，右边两列方键是动作和各页的分页（上下滚动），
// 左上是设置、公告和信箱，右上时钟条和消息横幅，左下角色卡，底部两个黄槽是打开对话和每日简报。
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { getBridge, type AgentdConnection } from '../../bridge';
import { get } from '../../bridge/agentd';
import { useMemory } from '../../data/memory';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { useCodex, useReleaseMail, useUnreadNotices } from '../../data/releaseMail';
import { useRoster } from '../../data/roster';
import { gameClips } from '../../design/gameClips.generated';
import { localMidnight, sortPending, unhidden } from '../../domain';
import { isoToMs } from '../../domain/units';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { doing as doingWord, stateWord } from '../../features/character/labels';
import { noticeText, openHelp } from '../../features/help';
import { language } from '../../i18n';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { useSavedSettingsRead } from '../../shell/hotkeys';
import { look, openQuickInput, stopSpeech, useDesktopOff } from '../../shell/desktopOps';
import { OPEN_PALETTE } from '../../shell/Layout';
import { pageTitle, useGo, type PageId } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { useVisibleRoutes } from '../../shell/registry';
import { pluginBlock, routeBlock } from '../../shell/switches';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn, Dialog, fxCalm, Stage3D, useGameClip } from '../../ui';
import { CharCard, CloseKey, NewsBanner, TopIcon, WatchKey, type NewsItem } from '../../ui/game';
import { nextReminder, reminderTime } from '../overview/briefModel';
import { useNow } from '../overview/nav';
import { isExpired } from '../overview/pending';
import { useOverview } from '../overview/useOverview';
import { useOverviewActions } from '../overview/useOverviewActions';
import { readState } from '../character/api';
import { failed } from '../character/operatorScene';
import { useLook } from '../character/useLook';
import { readNote } from '../inbox/notes';
import { dayText } from '../inbox/when';
import { isCandidate } from '../memory/model';
import { useToast } from '../../shell/toast';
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

/** Viewing distance for the watch's tilt, in stage px. */
const PERSPECTIVE = 1000;

/** Room kept clear round the stage: the tipped face and the slabs' walls and shadows reach about this far past it. */
const FIT_PAD = 28;

/** A layer `px` toward the viewer: the game's node depth ×−0.5 (keys −80, top icons −114, card −86.4, bar and map −24). */
const z = (px: number): CSSProperties => ({ transform: `translateZ(${px}px)` });

/** The fit's lower bound: at this scale the keys' 12px names, the stage's smallest text, render about 11px on the tipped face. */
const K_MIN = 0.925;

/** The least room the fit's lower bound leaves at the stage's sides: what a 900 px wide window has at K_MIN. Above and below it
 *  keeps FIT_PAD, so 关闭 stays clear of the window's drag strip along the top. */
const K_MIN_EDGE = 6;

const ACTS: Record<ActId, () => void> = {
  search: () => window.dispatchEvent(new Event(OPEN_PALETTE)),
  look: () => void look(),
  quickInput: () => void openQuickInput(),
  stopSpeech: () => void stopSpeech(),
};

/** `/health`, which no plug-in owns, and the connection it was read at. */
async function readHealth(): Promise<AgentdConnection> {
  const connection = await getBridge().agentd.connection();
  await get('/health');
  return connection;
}

/** What a read and the connection it carries say of 后台, for the status row. */
function connOf(connection: AgentdConnection | undefined, isError: boolean): Conn {
  if (!connection) return isError ? 'failed' : 'loading';
  if (connection !== 'connected') return connection === 'unauthorized' ? 'refused' : 'lost';
  return isError ? 'stale' : 'ok';
}

export function HomePage() {
  const { t } = useTranslation(['home', 'common', 'character']);
  const { state, demo, still } = useDemo();
  const go = useGo();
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
  const watchIn = useGameClip(gameClips.watchIn, hud, { autoplay: !still });
  const [entered, setEntered] = useState(false);
  const attended = useAttended();
  const tilt = useRef<HTMLDivElement>(null);
  const off = useDesktopOff();
  const dev = useDevMode();
  // Each widget reads only from the plug-in(s) that own its data; daily_brief owns only the today card and brief reads.
  const todayOff = pluginBlock('daily_brief', plugins);
  const todayOn = !todayOff;
  const pendingOn = plugins.personal_agent || plugins.coding_sessions || plugins.external_access;
  const remindersOn = plugins.personal_agent || plugins.external_access || todayOn;
  const deliveriesOn = plugins.personal_agent;
  const snapshotOn = pendingOn || todayOn;
  const { q, data: snap } = useOverview(demo, state, { snapshot: snapshotOn, running: false, brief: false });
  const health = useQuery({ queryKey: ['home', 'health'], queryFn: readHealth, enabled: !snapshotOn && state !== 'loading', refetchInterval: 60_000 });
  const now = useNow(snap.now, still);
  const toast = useToast();
  const act = useOverviewActions(now, toast, () => void q.refetch());
  const [quitting, setQuitting] = useState(false);
  const [quitBusy, setQuitBusy] = useState(false);
  const closeQuit = () => {
    setQuitting(false);
    setQuitBusy(false);
  };
  const confirmQuit = () => {
    if (quitBusy) return;
    setQuitBusy(true);
    void getBridge()
      .app.action('quit')
      .catch(() => {
        setQuitBusy(false);
        toast(t('page.quit.failed'), { severity: 'danger' });
      });
  };
  // 档案's 待确认 count: the memory page's own read, so either page fills the other's cache.
  const facts = useMemory({ enabled: plugins.light_ai && state !== 'loading' });
  const pending = useMemo(
    () => sortPending(snap.pending.filter((p) => !p.resolved && !act.decided[p.id])).filter((p) => !isExpired(p, now, snap.now)),
    [snap, now, act.decided],
  );
  const conn = snapshotOn ? connOf(q.data && snap.connection, q.isError) : connOf(health.data, health.isError);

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

  // The watch's keys, banner, card and bar are built again only when what they show changes, not on each minute of `now`.
  const leftKeys = useMemo(() => {
    const left = LEFT.flatMap((id): ListKey[] => {
      const r = listed(id);
      const closed = r && routeBlock(r, plugins);
      if (!r?.icon) return [];
      const base = { id, icon: r.icon, title: pageTitle(r), hotkey: r.hotkey };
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
          return <WatchKey key={t.id} box={k.box} pts={k.pts} mid={k.mid} big shift={KEY_SHIFT} plate={(i + 1) as 1 | 2 | 3 | 4} glyph={GLYPH[t.id as keyof typeof GLYPH]} icon={t.icon} title={t.title} hotkey={t.hotkey} dormant={t.dormant} g={LEFT_G[i]} onClick={t.onClick} />;
        })}
      </div>
    );
    // `listed` reads `routes`.
  }, [routes, plugins, todayOn, go, t]);
  // A disabled read still returns what it cached while 档案 was on.
  const asks = plugins.light_ai ? (facts.data?.facts.filter(isCandidate).length ?? 0) : 0;
  const right = useMemo(() => {
    const keys: ListKey[] = RIGHT.flatMap((k): ListKey[] => {
      const { to } = k;
      if ((k.dev && !dev) || (to && !listed(to.page))) return [];
      const base = { id: k.id, icon: k.icon, title: k.title, hotkey: k.hotkey };
      const cant = k.act && k.act in off ? off[k.act as keyof typeof off] : undefined;
      const closed = rightBlock(k, plugins);
      if (closed && !cant) return [{ ...base, dormant: closed.reason, onClick: () => go(closed.to) }];
      if (k.act) return [{ ...base, off: cant, onClick: ACTS[k.act] }];
      return [{ ...base, dot: k.id === 'facts' && asks > 0 ? t('page.factsDot', { count: asks }) : undefined, onClick: () => to && go(to) }];
    });
    // The keys of switched-off plug-ins go to the list's end, under what can be used now.
    return [...keys.filter((k) => !k.dormant), ...keys.filter((k) => k.dormant)];
  }, [routes, plugins, dev, off, asks, go, t]);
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
  const roster = useRoster(getBridge().capabilities.avatar);
  const outfit = roster.data?.find((c) => c.active)?.appearances.find((a) => a.id === worn)?.name ?? null;
  const settings = routeOf('settings');
  const inbox = routeOf('inbox');
  const unreadNotices = useUnreadNotices();
  const notices = unreadNotices.length;
  const { mails: releases, read, unread: mails, sync } = useReleaseMail();
  const { sync: syncNotices } = useCodex();
  const nextAt = next ? reminderTime(next.due_at, now) : null;
  // With neither, the banner names the newest unread notice and mail.
  const notice = unreadNotices[0];
  const mail = releases.find((m) => !read.has(m.id));
  const lang = language();
  const [body, name] = mail ? [mail.body, mail.name] : ['', ''];
  // The whole release note is parsed for its title: once per mail, not when the banner's other inputs change.
  const mailTitle = useMemo(() => readNote(body, name, lang).title, [body, name, lang]);
  const banner = useMemo(() => {
    const news: NewsItem[] = [
      ...(next && nextAt ? [{ kind: t('page.news.reminder'), title: next.title, at: nextAt, go: () => go(resolveWorkRoute(plugins, { kind: 'reminders' })) }] : []),
      ...(delivered ? [{ kind: t('page.news.delivery'), title: delivered.title, at: formatClock(delivered.produced_at), go: () => go({ page: 'tasks', sel: delivered.task_id }) }] : []),
    ];
    if (news.length === 0) {
      if (notice) news.push({ kind: t('common:nav.notice'), title: noticeText(notice).title, at: dayText(new Date(`${notice.date}T00:00`).getTime()), go: () => openHelp({ tab: 'notice', noticeId: notice.id }) });
      if (inbox && mail) news.push({ kind: pageTitle(inbox), title: mailTitle, at: dayText(isoToMs(mail.published_at)), go: () => go({ page: 'inbox', sel: mail.tag }) });
    }
    return <NewsBanner box={BANNER} items={news} still={still} />;
  }, [next, nextAt, delivered, notice, mail, mailTitle, inbox, plugins, go, t, still]);
  // New versions' mails and notices are fetched once a visit, and only while 自动检查更新 is on.
  const saved = useSavedSettingsRead();
  // The cached settings of an earlier visit may predate its being turned off.
  const lookForUpdates = saved.isSuccess && saved.isFetchedAfterMount && saved.data.update === true;
  useEffect(() => {
    if (!lookForUpdates) return;
    // agentd not answering leaves what is saved; 信箱 says so.
    void sync(false).catch(() => {});
    void syncNotices().catch(() => {});
  }, [lookForUpdates, sync, syncNotices]);
  // agentd keeps her body's state while the shell hides her.
  const hidden = useRuntimeSnapshot()[0]?.visibility.hidden === true;
  const doing = [snap.role?.app ? t('page.currentApp', { app: unhidden(snap.role.app) }) : null, hidden ? t('status.process.hidden') : snap.role?.doing].filter(Boolean).join(' │ ');
  // Her state on the disc, from /character/state, which no plug-in owns.
  const her = useQuery({ queryKey: ['character', 'state'], queryFn: readState, enabled: state !== 'loading', refetchInterval: 60_000 }).data;
  const herNow = her ? [doingWord(her.activity), her.labels.mood ? t('page.mood', { mood: stateWord('mood', her.labels.mood) }) : null].filter(Boolean).join(' │ ') || null : null;
  const card = useMemo(
    () =>
      character && (
        <CharCard
          box={CARD}
          name={snap.character.name ?? pageTitle(character)}
          en={false}
          head={snap.character.head ?? null}
          doing={doing}
          meta={<LiveCharMeta outfit={outfit} />}
          onClick={() => go({ page: 'character' })}
        />
      ),
    [character, snap.character.name, snap.character.head, doing, outfit, go],
  );
  const bar = useMemo(() => {
    // As the 对话 key: locked while every chat plug-in is off, and then it opens the first one's switch.
    const chat = routeOf('chat');
    const chatOff = chat && routeBlock(chat, plugins);
    const talk = { icon: 'send', title: t('page.openChat'), dormant: chatOff?.reason, onClick: () => go(chatOff ? chatOff.to : { page: 'chat' }) } as const;
    return <BottomBar left={talk} right={today && { icon: 'grid', title: pageTitle(today), dormant: todayOff?.reason, onClick: () => go(todayOff ? todayOff.to : { page: 'overview' }) }} />;
    // `routeOf` reads `routes`; `todayOff` follows `plugins`.
  }, [routes, plugins, today, go, t]);

  return (
    <div ref={fit} className={styles.page} data-page="home" onPointerMove={onMove} onPointerLeave={onLeave} onScroll={keepPut}>
      <div className={styles.stage} style={{ '--k': k, width: STAGE.w, height: STAGE.h } as CSSProperties}>
        <Stage3D w={STAGE.w} h={STAGE.h} perspective={PERSPECTIVE}>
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
            {settings && <TopIcon box={TOP_ICONS[0]} icon="settings" label={pageTitle(settings)} g="topBtn1" onClick={() => go({ page: 'settings' })} />}
            <span className={styles.guideFit} data-guide="home-notice" data-guide-fit="">
              <TopIcon box={TOP_ICONS[1]} icon="bell" label={notices > 0 ? t('page.noticeDot', { name: t('common:nav.notice'), count: notices }) : t('common:nav.notice')} dot={notices > 0} g="topBtn3" onClick={() => openHelp({ tab: 'notice' })} />
            </span>
            {inbox && <TopIcon box={TOP_ICONS[2]} icon="mail" label={mails > 0 ? t('page.mailDot', { name: pageTitle(inbox), count: mails }) : pageTitle(inbox)} dot={mails > 0} g="topBtn4" onClick={() => go({ page: 'inbox' })} />}
            </div>
            <div className={styles.layer} style={z(12)}>
            <Disc
              title={pendingOn ? t('common:status.pending') : t('page.now')}
              her={herNow}
              urgent={!pendingOn ? [] : q.data ? pending : q.isError ? null : []}
              act={act}
              go={go}
              onRetry={() => void q.refetch()}
            />
            </div>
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
            <Counters box={COUNTERS} now={snap.now} still={still} />
            <CloseKey box={QUIT} icon="power" danger label={t('common:actions.quitAgenticComplex')} onClick={() => setQuitting(true)} />
            <CloseKey box={CLOSE} />
            <Status box={STATUS} conn={conn} />
            {entered && !still && <Sway root={hud} on={attended} />}
          </div>
          </div>
        </Stage3D>
      </div>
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
