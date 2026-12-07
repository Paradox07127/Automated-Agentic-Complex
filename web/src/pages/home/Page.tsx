// 主页：手表菜单（watchpanel_pc）。中间是地图位置上要你批准的事和今日进度，左边四个大键是主要页面，右边两列方键是动作和各页的分页（上下滚动），
// 左上是设置、提醒和待处理，右上时钟条和消息横幅，左下角色卡，底部两个黄槽是打开对话和每日简报。
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { getBridge, type AgentdConnection } from '../../bridge';
import { get } from '../../bridge/agentd';
import { useMemory } from '../../data/memory';
import { gameClips } from '../../design/gameClips.generated';
import { formatClock, fromGoal, localMidnight, sortPending, type WireGoal } from '../../domain';
import { doing as doingWord, stateWord } from '../../features/character/labels';
import { openHelp } from '../../features/help';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { look, openQuickInput, stopSpeech, useDesktopOff } from '../../shell/desktopOps';
import { OPEN_PALETTE } from '../../shell/Layout';
import { pageTitle, useGo, type PageId } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { useVisibleRoutes } from '../../shell/registry';
import { offReason, routeOff, switchRoute } from '../../shell/switches';
import { resolveWorkRoute } from '../../shell/resolveWorkRoute';
import { Btn, Dialog, fxCalm, Stage3D, useGameClip } from '../../ui';
import { CharCard, CloseKey, NewsBanner, TopIcon, WatchKey, type NewsItem } from '../../ui/game';
import { nextReminder, reminderTime, runRows } from '../overview/briefModel';
import { useNow } from '../overview/nav';
import { isExpired } from '../overview/pending';
import { useOverview } from '../overview/useOverview';
import { useOverviewActions } from '../overview/useOverviewActions';
import { readState } from '../character/api';
import { useLook } from '../character/useLook';
import { isCandidate } from '../memory/model';
import { CreateDialog } from '../tasks/CreateDialog';
import { draftFor, type CreateDraft } from '../tasks/CreateForm';
import { useToast } from '../../shell/toast';
import { BottomBar, Counters, LiveCharMeta } from './Cards';
import { Disc, Now, type RunItem } from './Disc';
import { BANNER, CARD, CLOSE, COUNTERS, HELP, leftTiles, QUIT, STAGE, STATUS, TOP_ICONS } from './geometry';
import { RightList, type ListKey } from './RightList';
import { RIGHT, type ActId } from './rightKeys';
import { Contours, Floor } from './Terrain';
import { Status, type Conn } from './Top';
import { Backdrop, Logo, Rings } from './Rings';
import { useFit } from './useFit';
import { Sway, useAttended } from './watchMotion';
import styles from './Home.module.css';

/** Page keys with their routes' icons. A key shows while its page is offered (devOnly in 开发者模式); a page whose plug-in is off opens 已关闭. */
const LEFT: readonly string[] = ['character', 'chat', 'memory', 'tasks'];
/** The watch's CharInfo, Activity, Gacha and Purchase keys, top to bottom. */
const LEFT_G = ['charInfo', 'activity', 'gacha', 'purchase'] as const;

/** Run ends that do not count as done on the disc's report. */
const FAILED: ReadonlySet<string> = new Set(['failed', 'error', 'interrupted']);

/** Viewing distance for the watch's tilt, in stage px. */
const PERSPECTIVE = 1000;

/** Room kept clear round the stage: the tipped face and the slabs' walls and shadows reach about this far past it. */
const FIT_PAD = 28;

/** A layer `px` toward the viewer: the game's node depth ×−0.5 (keys −80, top icons −114, card −86.4, bar and map −24). */
const z = (px: number): CSSProperties => ({ transform: `translateZ(${px}px)` });

/** The fit's lower bound: at this scale the keys' 12px names, the stage's smallest text, render about 11px on the tipped face. */
const K_MIN = 0.925;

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
  const { t } = useTranslation(['home', 'common', 'shell']);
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
  // 待处理, 提醒, the disc's items and the bottom card.
  const today = routeOf('overview');
  const [fit, k] = useFit<HTMLDivElement>(STAGE.w, STAGE.h, FIT_PAD, K_MIN);
  const hud = useRef<HTMLDivElement>(null);
  const watchIn = useGameClip(gameClips.watchIn, hud, { autoplay: !still });
  const [entered, setEntered] = useState(false);
  const attended = useAttended();
  const tilt = useRef<HTMLDivElement>(null);
  const off = useDesktopOff();
  const dev = useDevMode();
  // Each widget reads only from the plug-in(s) that own its data; daily_brief owns only the today card and brief reads.
  const todayOn = plugins.daily_brief;
  const pendingOn = plugins.personal_agent || plugins.coding_sessions || plugins.external_access;
  const runningOn = plugins.personal_agent || plugins.coding_sessions;
  const remindersOn = plugins.personal_agent || plugins.external_access || todayOn;
  const deliveriesOn = plugins.personal_agent;
  const snapshotOn = pendingOn || runningOn || todayOn;
  // With 每日简报 off, what a switched-off plug-in would fill is left out rather than shown 已关闭.
  const hideOff = !todayOn;
  const { q, reads, data: snap, brief } = useOverview(demo, state, { snapshot: snapshotOn, running: runningOn, brief: todayOn });
  const health = useQuery({ queryKey: ['home', 'health'], queryFn: readHealth, enabled: !snapshotOn && state !== 'loading', refetchInterval: 60_000 });
  const now = useNow(snap.now, still);
  const toast = useToast();
  const act = useOverviewActions(snap, now, go, toast, () => void q.refetch());
  const [draft, setDraft] = useState<CreateDraft | null>(null);
  const [quitting, setQuitting] = useState(false);
  // 档案's 待确认 count: the memory page's own read, so either page fills the other's cache.
  const facts = useMemory({ enabled: plugins.light_ai && state !== 'loading' });
  const goals = useQuery({
    queryKey: ['home', 'goals'],
    queryFn: async () => (await get<{ goals: WireGoal[] }>('/agent/goals')).goals.map((g) => fromGoal(g, [])),
    enabled: draft != null,
  });
  const pending = useMemo(
    () => sortPending(snap.pending.filter((p) => !p.resolved && !act.decided[p.id])).filter((p) => !isExpired(p, now, snap.now)),
    [snap, now, act.decided],
  );
  const run = useMemo(() => runRows(snap, brief?.convs ?? []), [snap, brief]);
  const conn = snapshotOn ? connOf(q.data && snap.connection, q.isError) : connOf(health.data, health.isError);
  // 在做 counts 智能体会话's sessions and 派发任务与定时任务's runs.
  const counts = { pending: pendingOn && q.data ? pending.length : null, ...(runningOn && { running: reads.running.data ? run.rows.length : null }) };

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

  const pages = (keys: readonly string[]) =>
    keys.flatMap((id): ListKey[] => {
      const r = listed(id);
      const closed = r && routeOff(r, plugins);
      if (!r?.icon || (closed && hideOff)) return [];
      const base = { id, icon: r.icon, title: pageTitle(r), hotkey: r.hotkey };
      if (!closed) return [{ ...base, dormant: undefined, onClick: () => go({ page: id as PageId }) }];
      // 任务 with 派发任务与定时任务 off: today's runs are on 每日简报, which is on whenever this key shows.
      if (id === 'tasks') return [{ ...base, dormant: undefined, onClick: () => go(resolveWorkRoute(plugins, { kind: 'jobs' })) }];
      const plugin = (r.plugin ?? r.pluginsAny?.[0])!;
      return [{ ...base, dormant: closed, onClick: () => go(switchRoute(plugin)) }];
    });
  const acts: Record<ActId, () => void> = {
    dispatch: () => setDraft(draftFor('role')),
    search: () => window.dispatchEvent(new Event(OPEN_PALETTE)),
    look: () => void look(),
    quickInput: () => void openQuickInput(),
    stopSpeech: () => void stopSpeech(),
  };
  const left = pages(LEFT);
  // A disabled read still returns what it cached while 档案 was on.
  const asks = plugins.light_ai ? (facts.data?.facts.filter(isCandidate).length ?? 0) : 0;
  const keys: ListKey[] = RIGHT.flatMap((k): ListKey[] => {
    const { to, plugin } = k;
    if ((k.dev && !dev) || (to && !listed(to.page)) || (k.id === 'time' && !plugins.screen_awareness)) return [];
    const base = { id: k.id, icon: k.icon, title: k.title, hotkey: k.hotkey };
    const cant = k.act && k.act in off ? off[k.act as keyof typeof off] : undefined;
    if (plugin && !plugins[plugin] && !cant) return [{ ...base, dormant: offReason(plugin), onClick: () => go(switchRoute(plugin)) }];
    if (k.act) return [{ ...base, off: cant, onClick: acts[k.act] }];
    return [{ ...base, dot: k.id === 'facts' && asks > 0 ? t('page.factsDot', { count: asks }) : undefined, onClick: () => to && go(to) }];
  });
  // The keys of switched-off plug-ins go to the list's end, under what can be used now.
  const right = [...keys.filter((k) => !k.dormant), ...keys.filter((k) => k.dormant)];
  const next = remindersOn && q.data ? nextReminder(snap.reminders, now) : null;
  const t0 = localMidnight(now);
  const delivered = deliveriesOn && q.data ? snap.deliveries.filter((d) => !d.redacted && d.produced_at >= t0).sort((a, b) => b.produced_at - a.produced_at)[0] : undefined;
  const news: NewsItem[] = [
    ...(next ? [{ kind: t('page.news.reminder'), title: next.title, at: reminderTime(next.due_at, now), go: () => go(resolveWorkRoute(plugins, { kind: 'reminders' })) }] : []),
    ...(delivered ? [{ kind: t('page.news.delivery'), title: delivered.title, at: formatClock(delivered.produced_at), go: () => go({ page: 'tasks', sel: delivered.task_id }) }] : []),
  ];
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
  const leftKeys = leftTiles(left.length);
  const character = routeOf('character');
  const worn = useLook().id;
  const roster = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled: getBridge().capabilities.avatar });
  const outfit = roster.data?.find((c) => c.active)?.appearances.find((a) => a.id === worn)?.name ?? null;
  const settings = routeOf('settings');
  const waiting = (counts.pending ?? 0) > 0;
  const runs = snap.day.runs;
  // Today's runs come from the running read (派发任务与定时任务's /agent/runs); without that plug-in there are none to wait for.
  const runsRead = !plugins.personal_agent || reads.running.data != null;
  const done = runs.filter((r) => r.ended_at != null && !FAILED.has(r.state)).length;
  const report = todayOn && q.data && runsRead ? { done, total: runs.length, running: counts.running } : null;
  const runItems: RunItem[] | null =
    runningOn && reads.running.data
      ? run.rows.map((r): RunItem =>
          r.k === 'conv'
            ? { id: r.id, kind: 'conv', title: r.conv.title, sub: null, go: () => go({ page: 'chat', conv: r.id }) }
            : r.k === 'task'
              ? { id: r.id, kind: 'task', title: r.task.title, sub: r.task.agent ?? null, go: () => go({ page: 'tasks', sel: r.id }) }
              : // The tasks page lists no external session; its row switches to its terminal.
                { id: r.id, kind: 'agent', title: r.session.title, sub: r.session.agent, go: () => (r.session.own ? go({ page: 'tasks', sel: r.session.task_id ?? r.id }) : act.onJumpSession(r.session)) },
        )
      : null;
  const doing = [snap.role?.app ? t('page.currentApp', { app: snap.role.app }) : null, snap.role?.doing].filter(Boolean).join(' │ ');
  // The disc's lists all off: it shows the time and her state from /character/state, which no plug-in owns.
  const her = useQuery({ queryKey: ['character', 'state'], queryFn: readState, enabled: !snapshotOn && state !== 'loading', refetchInterval: 60_000 }).data;
  const herNow = her ? [doingWord(her.activity), her.labels.mood ? t('page.mood', { mood: stateWord('mood', her.labels.mood) }) : null].filter(Boolean).join(' │ ') || null : null;
  const talk = { icon: 'send', title: t('page.openChat'), onClick: () => go({ page: 'chat' }) } as const;

  return (
    <div ref={fit} className={styles.page} data-page="home" onPointerMove={onMove} onPointerLeave={onLeave} onScroll={keepPut}>
      <div className={styles.stage} style={{ '--k': k, width: STAGE.w, height: STAGE.h } as CSSProperties}>
        <Stage3D w={STAGE.w} h={STAGE.h} perspective={PERSPECTIVE}>
          <div ref={tilt} className={styles.tilt}>
          <div ref={hud} className={styles.hud} data-hud="" data-g="watch">
            <Floor />
            <Backdrop />
            <div className={styles.map} data-g="map" aria-hidden="true">
              <Contours />
            </div>
            <Rings />
            <Logo />
            <div className={styles.layer} style={z(57)}>
            {settings && <TopIcon box={TOP_ICONS[0]} icon="settings" label={pageTitle(settings)} named g="topBtn1" onClick={() => go({ page: 'settings' })} />}
            {today && (
              <>
                {!hideOff && <TopIcon box={TOP_ICONS[1]} icon="bell" label={t('page.reminders')} named g="topBtn3" onClick={() => go(resolveWorkRoute(plugins, { kind: 'reminders' }))} />}
                {pendingOn && (
                  <TopIcon
                    box={TOP_ICONS[2]}
                    icon="warn"
                    label={t('page.pendingCount', { n: counts.pending ?? '—' })}
                    named
                    dot={waiting ? (attended ? 'live' : 'still') : undefined}
                    g="topBtn4"
                    onClick={() => go(resolveWorkRoute(plugins, { kind: 'pending' }))}
                  />
                )}
              </>
            )}
            </div>
            <div className={styles.layer} style={z(12)}>
            <Disc
              title={snapshotOn ? t('common:status.pending') : t('page.now')}
              urgent={pendingOn && q.data ? pending : []}
              report={report}
              running={runItems}
              act={act}
              go={go}
              idle={!snapshotOn && <Now now={now} her={herNow} />}
            />
            </div>
            <div className={styles.layer} style={z(40)} role="group" aria-label={t('page.mainPages')} data-guide="home-pages" data-guide-fit="">
              {left.map((t, i) => {
                const k = leftKeys[i]!;
                return <WatchKey key={t.id} box={k.box} pts={k.pts} mid={k.mid} big icon={t.icon} title={t.title} hotkey={t.hotkey} dormant={t.dormant} g={LEFT_G[i]} onClick={t.onClick} />;
              })}
            </div>
            <RightList keys={right} scale={k} style={z(40)} />
            {((today && todayOn) || news.length > 0) && (
              <div className={styles.layer} style={z(40)}>
                <NewsBanner box={BANNER} items={news} still={still} />
              </div>
            )}
            {character && (
              <div className={styles.layer} style={z(43)}>
              <CharCard
                box={CARD}
                name={snap.character.name ?? pageTitle(character)}
                en={false}
                head={snap.character.head ?? null}
                doing={doing}
                meta={<LiveCharMeta outfit={outfit} />}
                onClick={() => go({ page: 'character' })}
              />
              </div>
            )}
            <div className={styles.layer} style={z(12)}>
            <BottomBar left={hideOff ? undefined : talk} right={hideOff ? talk : today && { icon: 'grid', title: pageTitle(today), onClick: () => go({ page: 'overview' }) }} />
            </div>
            <Counters box={COUNTERS} now={now} still={still} />
            <CloseKey box={QUIT} icon="power" danger label={t('common:actions.quitAgenticComplex')} onClick={() => setQuitting(true)} />
            <span className={styles.guideFit} data-guide="home-help" data-guide-fit="">
              <CloseKey box={HELP} icon="help" label={t('shell:commandBar.help')} onClick={openHelp} />
            </span>
            <CloseKey box={CLOSE} />
            <Status box={STATUS} conn={conn} />
            {entered && !still && <Sway root={hud} on={attended} />}
          </div>
          </div>
        </Stage3D>
      </div>
      <Dialog
        open={quitting}
        title={t('common:actions.quitAgenticComplex')}
        onClose={() => setQuitting(false)}
        footer={
          <>
            <Btn variant="secondary" onClick={() => setQuitting(false)}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn variant="danger" onClick={() => void getBridge().app.action('quit')}>
              {t('page.quit.confirm')}
            </Btn>
          </>
        }
      >
        {t('page.quit.body')}
      </Dialog>
      <CreateDialog
        draft={draft}
        setDraft={setDraft}
        goals={goals.data ?? []}
        push={toast}
        onCreated={(select) => {
          void q.refetch();
          go({ page: 'tasks', ...(select ? { sel: select } : {}) });
        }}
      />
    </div>
  );
}
