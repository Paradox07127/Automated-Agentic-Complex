import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { keyText } from '../../bridge/platformText';
import { AgentdCallError, del, get, put } from '../../bridge/agentd';
import type { MemoryPausedResponse, MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import { dropRecordReads } from '../../data/accessReset';
import { EPISODES_KEY } from '../../data/episodes';
import { characterMemoryOwner, FACTS_KEY, factsKey, useMemory, type MemoryView } from '../../data/memory';
import { useRoster } from '../../data/roster';
import { dayKey } from '../../domain';
import { bridgeFailure } from '../../domain/errorText';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { usePageParams } from '../../shell/feedback';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate as go } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Menu, SearchField, useKeepFocus } from '../../ui';
import { GameSeg, Ground, PowerState, WikiTabs } from '../../ui/game';
import { PipelineView } from '../pipeline/Page';
import { Archive } from './Archive';
import { EVIDENCE_KEYS, RUNS_KEY, useLastConsolidation } from './data';
import { errorText } from './errors';
import { isCandidate, profileBlock, SRC, SRC_ORDER, stamp } from './model';
import { ClearCard } from './Papers';
import { Off, Unlinked } from './Power';
import { Projects } from './Projects';
import { Review } from './Review';
import { useWrites } from './useFacts';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import styles from './Page.module.css';

type View = 'about' | 'projects' | 'activity' | 'pipeline';
/** The switches worklog.py `tick` needs before it gathers work projects; 记录 on this page is the fourth. */
const PROJECT_PLUGINS: PluginId[] = ['daily_brief', 'screen_awareness', 'coding_sessions'];
/** `?view=`; null opens 档案. */
function viewParam(p: URLSearchParams): View | null {
  const v = p.get('view');
  return v === 'about' || v === 'projects' || v === 'activity' || v === 'pipeline' ? v : null;
}

function srcQuery(v: string | null): string | null {
  const s = SRC_ORDER.find((x) => x === v || SRC[x].key === v);
  return s ? SRC[s].full : null;
}

export function MemoryPage() {
  const { state, demo, still } = useDemo();
  const params = usePageParams();
  const qc = useQueryClient();
  const now = appNow();

  const { t, i18n } = useTranslation(['memory', 'common', 'plugins']);
  const owner = params.get('owner');
  const plugins = usePlugins();
  const mem = useMemory({ owner, enabled: state !== 'loading' && state !== 'error' });
  const roster = useRoster(owner != null);
  const who = owner ? (roster.data?.find((c) => c.id === owner)?.name ?? t('page.thisOperator')) : null;
  const runs = useLastConsolidation(plugins.light_ai && (state == null || state === 'error'));
  const empty = state === 'empty';
  const dev = useDevMode();
  const facts = useMemo(() => (empty ? [] : mem.data?.facts), [empty, mem.data]);
  const write = useWrites(owner);
  const [pausedDemo, setPausedDemo] = useState(demo === 'paused');
  // Undefined until GET /memory answers: the switch shows neither 开 nor 关.
  const recording = pausedDemo ? false : mem.data?.recording;
  const projectsOff = PROJECT_PLUGINS.filter((p) => !plugins[p]);
  const projectsOn = projectsOff.length === 0 && recording !== false;
  const nameList = (ids: PluginId[]) => new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(ids.map((p) => t(`plugins:${p}`)));

  const root = useRef<HTMLDivElement>(null);
  useKeepFocus(root);
  const [picked, setPicked] = useState<View | null>(viewParam(params));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  // 清空 holds the owner it was opened for, and closes (dropping the typed word) once the address names another.
  const [clearing, setClearing] = useState<{ owner: string | null } | null>(null);
  if (clearing && clearing.owner !== owner) setClearing(null);
  const view: View = picked == null || (picked === 'pipeline' && !dev) ? 'about' : picked;
  const work = useQuery({
    queryKey: ['memory', 'tasks'],
    queryFn: async () => (await get<MemoryTasksResponse>('/memory/tasks?status=active,parked,done,uncertain')).tasks,
    enabled: state !== 'loading' && !empty && projectsOn && view === 'projects',
  });
  const sel = params.get('sel');
  const arrivedQ = params.get('q') ?? srcQuery(params.get('src')) ?? '';
  const [q, setQ] = useState(arrivedQ);

  useEffect(() => setPicked(viewParam(params)), [params]);
  useEffect(() => setQ(arrivedQ), [arrivedQ]);

  const anyPlugin = plugins.light_ai || plugins.daily_brief || plugins.screen_awareness;
  useEffect(() => {
    if (!anyPlugin) return;
    const reread = (...keys: QueryKey[]) => keys.forEach((queryKey) => void qc.invalidateQueries({ queryKey }));
    const rereadAll = () => reread(['memory'], ['pipeline'], EPISODES_KEY);
    return getBridge().feed.subscribe((e) => {
      if (e.event === 'reset') rereadAll();
      if (e.event !== 'memory') return;
      const { action, fact_id: id } = JSON.parse(e.data) as { action: string; fact_id?: string };
      // A usage-cap refusal changes no rows, only 上次整理 and the 管线 tab's runs.
      if (action === 'paused') return reread(RUNS_KEY, ['pipeline']);
      reread(FACTS_KEY);
      // Any change but an add redacts every run's quotes in agentd (memory.py `_redact_agent_journal`).
      if (action !== 'added') reread(...EVIDENCE_KEYS, ['pipeline']);
      if (action === 'extracted') reread(RUNS_KEY);
      if (action === 'added' && id) setFresh((s) => new Set(s).add(id));
    }, rereadAll);
  }, [qc, anyPlugin]);

  // A fact the list no longer holds keeps no 新 mark; the read an add starts cancels any older one, so it lists the new fact.
  useEffect(() => {
    if (!facts) return;
    const listed = new Set(facts.map((f) => f.id));
    setFresh((s) => ([...s].every((id) => listed.has(id)) ? s : new Set([...s].filter((id) => listed.has(id)))));
  }, [facts]);

  // The daily caps reset at agentd's local midnight (usage.py `_day`), with no event; read 上次整理 again then.
  useEffect(() => {
    if (!runs.capped) return;
    const midnight = new Date().setHours(24, 0, 0, 0);
    const timer = setTimeout(() => void qc.invalidateQueries({ queryKey: RUNS_KEY }), midnight - Date.now());
    return () => clearTimeout(timer);
  }, [qc, runs.capped]);

  // One PUT at a time: a press before agentd answers is dropped.
  const toggling = useRef(false);
  const onRecording = async (on: boolean) => {
    if (toggling.current) return;
    toggling.current = true;
    try {
      const r = await put<MemoryPausedResponse>('/memory/paused', { paused: !on });
      setPausedDemo(false);
      qc.setQueryData<MemoryView>(factsKey(owner), (d) => d && { ...d, recording: !r.paused });
      toast(r.paused ? t('toast.paused') : t('toast.resumed'));
    } catch (e) {
      toast(t('toast.failed.toggle', { reason: errorText(e) }), { severity: 'danger' });
    } finally {
      toggling.current = false;
    }
  };
  const onExport = async () => {
    try {
      const path = owner ? `/memory/export?owner=${characterMemoryOwner(owner)}` as const : '/memory/export';
      const saved = await getBridge().files.saveAgentdExport({ path, suggestedName: t('page.exportFile') });
      toast(saved ? (who ? t('toast.exportedOne', { who }) : t('toast.exportedAll')) : t('toast.exportCanceled'));
    } catch (e) {
      toast(t('toast.failed.export', { reason: t(bridgeFailure(e).code === 'offline' ? 'toast.exportReason.offline' : 'toast.exportReason.failed') }), { severity: 'danger' });
    }
  };
  const onClear = () => {
    setClearing(null);
    void del<{ facts_deleted: number }>(owner ? `/memory?scope=character_facts&character=${encodeURIComponent(owner)}` : '/memory?scope=facts')
      .then((r) => toast(who ? t('toast.clearedOne', { who, count: r.facts_deleted }) : t('toast.clearedAll', { count: r.facts_deleted })))
      .catch((e: unknown) => toast(t('toast.failed.clear', { reason: errorText(e) }), { severity: 'danger' }))
      // A cleared fact also retires the episodes it cites.
      .finally(() => dropRecordReads(qc));
  };

  // `?demo=disconnected`: agentd is gone while the page keeps the facts it read.
  const offline = demo === 'disconnected' || (mem.error instanceof AgentdCallError && mem.error.code === 'offline');
  const memError = state === 'error' ? t('page.storeBusy') : mem.isError && !mem.data && !offline ? errorText(mem.error) : null;
  const asks = facts?.filter(isCandidate).length ?? 0;
  const lastRun = empty ? null : runs.pending ? undefined : runs.lastAt;
  // GET /memory/export writes the confirmed facts only; 清空 (scope=facts) keeps the name and the birthday.
  const exportable = facts?.some((f) => !isCandidate(f)) ?? false;
  const clearable = facts?.filter((f) => f.kind !== 'name' && f.kind !== 'birthday') ?? [];
  const actions = (
    <>
      {dev && (
        <Btn size="sm" variant="text" onClick={() => go({ page: 'memory', view: 'pipeline', station: 'mem' })}>
          {t('page.pipelineLink')}
        </Btn>
      )}
      <Menu
        label={t('page.manage')}
        align="right"
        items={[
          {
            kind: 'item',
            label: who ? t('page.exportOne', { who }) : t('page.exportAll'),
            disabled: offline || !exportable,
            reason: t(offline ? 'page.unlinked' : 'page.exportNone'),
            onSelect: () => void onExport(),
          },
          ...(clearable.length > 0 ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: t('page.clearMenu'), danger: true, disabled: offline, reason: t('page.unlinked'), onSelect: () => setClearing({ owner }) }] : []),
        ]}
      />
    </>
  );
  const tabs = [
    { id: 'about', label: t('common:nav.profile'), icon: 'file' as const, sprite: 'narrate' as const, ...(asks > 0 ? { mark: t('page.pendingMark') } : {}), dormant: profileBlock(plugins)?.reason },
    { id: 'projects', label: t('common:nav.projects'), icon: 'folder' as const, sprite: 'backpack_icon' as const, dormant: projectsOff[0] ? offReason(projectsOff[0]) : undefined },
    { id: 'activity', label: t('common:nav.recap'), icon: 'history' as const, sprite: 'ui_main_menu_date_btn' as const, guide: plugins.screen_awareness ? 'memory-review' : undefined, dormant: plugins.screen_awareness ? undefined : offReason('screen_awareness') },
    ...(dev ? [{ id: 'pipeline', label: t('page.pipelineTab'), icon: 'hub' as const }] : []),
  ];
  const projects = (
    <Projects
      tasks={empty || !projectsOn ? [] : work.data}
      error={work.isError ? errorText(work.error) : null}
      onRetry={() => void work.refetch()}
      initialQ={arrivedQ}
      onSession={(id, at) => go({ page: 'overview', tab: 'tm', date: dayKey(at), sum: id })}
    />
  );
  const archive = (
    <Archive
      key={sel ?? ''}
      facts={facts}
      fetched={mem.isFetchedAfterMount}
      error={memError}
      onRetry={() => void mem.refetch()}
      now={now}
      still={still}
      interactive={!offline}
      fresh={fresh}
      initialSel={sel}
      q={q}
      write={write}
      onJump={(ev) => go(ev.k === 'chat' ? { page: 'chat' } : { page: 'overview', tab: 'tm', date: ev.date, ep: ev.ep })}
      onChat={() => go({ page: 'chat' })}
      scope={who}
      actions={actions}
      notice={
        !plugins.light_ai && (
          <PowerState state="off" mode="block" title={t('plugins:light_ai')} reason={t('page.off.light_ai')} action={{ label: t('common:actions.turnOnInSettings'), onClick: () => go(switchRoute('light_ai')) }}>
            {null}
          </PowerState>
        )
      }
    />
  );
  const capped = lastRun !== undefined && runs.capped && !empty;
  const tools = (
    <span className={styles.tools}>
      {view === 'about' && facts != null && facts.length > 0 && (
        <span className={styles.search}>
          <SearchField look="bar" value={q} label={t('archive.search')} placeholder={t('archive.search')} shortcut={keyText('⌘F')} maxLength={500} onChange={setQ} />
        </span>
      )}
      <span className={styles.recLabel} aria-hidden="true">
        {t('page.record')}
      </span>
      <span className={styles.rec} title={offline ? t('page.unlinked') : lastRun === undefined || capped ? undefined : lastRun != null ? t('page.lastRun', { time: stamp(lastRun, now) }) : runs.error ? t('page.lastRunFailed', { reason: errorText(runs.error) }) : t('page.neverRun')}>
        <GameSeg
          tone="bar"
          label={t('page.record')}
          width={92}
          disabled={offline || recording == null}
          value={recording == null ? '' : recording ? 'on' : 'off'}
          options={[
            { value: 'on', label: t('page.recOn') },
            { value: 'off', label: t('page.recOff') },
          ]}
          onChange={(v) => void onRecording(v === 'on')}
        />
      </span>
    </span>
  );

  return (
    <div ref={root} className={styles.page} data-page="memory">
      <PageHeaderSlot
        right={
          view !== 'pipeline' &&
          plugins.light_ai &&
          capped && (
            <span className={styles.capped} role="status" aria-label={t('page.capped')} title={t('page.cappedTitle')}>
              <i aria-hidden="true" />
              {t('page.capped')}
            </span>
          )
        }
        action={view !== 'pipeline' && tools}
        {...(view === 'about' ? {} : { title: [t('common:nav.memory'), tabs.find((x) => x.id === view)?.label ?? ''] })}
      />
      <span className={styles.paper}>
        <Ground tone="paper" />
      </span>
      <span className={styles.dark}>
        <Ground tone="dark" />
      </span>
      <EdgeDeco />
      <span className={styles.tabs}>
        <WikiTabs label={t('page.viewTabs')} value={view} onChange={(id) => setPicked(id as View)} tabs={tabs} />
      </span>
      {view === 'pipeline' ? (
        <div className={styles.pipe}>
          <PipelineView />
        </div>
      ) : view === 'projects' ? (
        projectsOff[0] ? (
          <Off plugin={projectsOff[0]} title={t(`plugins:${projectsOff[0]}`)} reason={t('page.off.projects', { names: nameList(projectsOff), all: nameList(PROJECT_PLUGINS) })}>
            {projects}
          </Off>
        ) : recording === false ? (
          <PowerState state="off" mode="page" title={t('page.record')} reason={t('page.off.recording')} action={{ label: t('page.resume'), onClick: () => void onRecording(true) }}>
            {projects}
          </PowerState>
        ) : (
          projects
        )
      ) : view === 'activity' ? (
        plugins.screen_awareness ? (
          <Review />
        ) : (
          <Off plugin="screen_awareness" title={t('plugins:screen_awareness')} reason={t('page.off.screen_awareness')}>
            <Review reads={false} />
          </Off>
        )
      ) : offline ? (
        <Unlinked title={t('page.unlinkedTitle')} reason={t('page.unlinked')}>
          {archive}
        </Unlinked>
      ) : (
        archive
      )}
      {clearing && <ClearCard who={who} facts={clearable} onCancel={() => setClearing(null)} onConfirm={onClear} />}
    </div>
  );
}
