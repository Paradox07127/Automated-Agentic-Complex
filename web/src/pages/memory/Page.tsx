import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { appNow } from '../../bridge/clock';
import { keyText } from '../../bridge/platformText';
import { AgentdCallError, del, get, put } from '../../bridge/agentd';
import type { MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import type { BridgeError } from '../../bridge/protocol';
import { dropRecordReads } from '../../data/accessReset';
import { EPISODES_KEY } from '../../data/episodes';
import { characterMemoryOwner, FACTS_KEY, factsKey, useMemory, type MemoryView } from '../../data/memory';
import { useRoster } from '../../data/roster';
import { dayKey, type Fact, type FactKind } from '../../domain';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { usePageParams } from '../../shell/feedback';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { useGo } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { offReason, switchRoute } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Menu, SearchField } from '../../ui';
import { GameSeg, Ground, PowerState, WikiTabs } from '../../ui/game';
import { PipelineView } from '../pipeline/Page';
import { Archive } from './Archive';
import { EVIDENCE_KEYS, RUNS_KEY, useLastConsolidation, type Evidence } from './data';
import { errorText } from './errors';
import { factText, isCandidate, profileBlock, SRC, SRC_ORDER, stamp } from './model';
import { ClearCard } from './Papers';
import { Off, Unlinked } from './Power';
import { Projects } from './Projects';
import { Review } from './Review';
import { useFacts, type WriteResult } from './useFacts';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import styles from './Page.module.css';

type View = 'about' | 'projects' | 'activity' | 'pipeline';
/** The switches worklog.py `tick` needs before it gathers work projects; 记录 on this page is the fourth. */
const PROJECT_PLUGINS: PluginId[] = ['daily_brief', 'screen_awareness', 'coding_sessions'];
/** What a failed write says it could not do (`toast.failed.*`). */
type FailVerb = 'remember' | 'correct' | 'ignore' | 'delete' | 'lock' | 'unlock' | 'quiet' | 'unquiet';

/** `?view=`; a fact selection or a source opens 档案, otherwise 档案 unless asked for. */
function viewParam(p: URLSearchParams): View | null {
  const v = p.get('view');
  return v === 'about' || v === 'projects' || v === 'activity' || v === 'pipeline' ? v : null;
}

/** `?src=` (agentd's source name or its short key) lands as a search for that source's name. */
function srcQuery(v: string | null): string | null {
  const s = SRC_ORDER.find((x) => x === v || SRC[x].key === v);
  return s ? SRC[s].full : null;
}

/**
 * 记忆：页签 档案（默认）/ 项目 / 回顾，开发者模式里加 管线；插件关着的页签照常在、图标是挂锁，选中后整页已关闭。
 * 顶栏是「记录」开关，上次整理在它的 ⓘ 里（管线换上它自己的读数），底栏是各页签自己的键位说明和操作。
 */
export function MemoryPage() {
  const { state, demo, still } = useDemo();
  const params = usePageParams();
  const go = useGo();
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
  const model = useFacts(facts ?? [], owner);
  const [pausedDemo, setPausedDemo] = useState(demo === 'paused');
  // Undefined until GET /memory answers: the switch shows neither 开 nor 关.
  const recording = pausedDemo ? false : mem.data?.recording;
  const projectsOff = PROJECT_PLUGINS.filter((p) => !plugins[p]);
  const projectsOn = projectsOff.length === 0 && recording !== false;
  const nameList = (ids: PluginId[]) => new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(ids.map((p) => t(`plugins:${p}`)));

  const [picked, setPicked] = useState<View | null>(viewParam(params));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  // 清空 holds the owner it was opened for, and closes (dropping the typed word) once the address names another.
  const [clearing, setClearing] = useState<{ owner: string | null } | null>(null);
  if (clearing && clearing.owner !== owner) setClearing(null);
  const [exportOff, setExportOff] = useState<string | null>(null);
  const view: View = picked === 'pipeline' && !dev ? 'about' : (picked ?? 'about');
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

  // /feed memory events (server.py, integration.py, memory_pipeline.py): rows change live, a finished run moves 上次整理.
  const anyPlugin = plugins.light_ai || plugins.daily_brief || plugins.screen_awareness;
  useEffect(() => {
    if (!anyPlugin) return;
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event === 'reset') for (const queryKey of [['memory'], ['pipeline'], EPISODES_KEY]) void qc.invalidateQueries({ queryKey });
        if (e.event !== 'memory') return;
        let d: { action?: string; fact_id?: string };
        try {
          d = JSON.parse(e.data) as typeof d;
        } catch {
          d = {};
        }
        // A usage-cap refusal changes no rows, only 上次整理 and the 管线 tab's runs.
        if (d.action === 'paused') {
          void qc.invalidateQueries({ queryKey: ['pipeline'] });
          return void qc.invalidateQueries({ queryKey: RUNS_KEY });
        }
        void qc.invalidateQueries({ queryKey: FACTS_KEY });
        // Any change but an add redacts every run's quotes in agentd (memory.py `_redact_agent_journal`).
        if (d.action !== 'added') for (const queryKey of [...EVIDENCE_KEYS, ['pipeline']]) void qc.invalidateQueries({ queryKey });
        if (d.action === 'extracted') for (const queryKey of [RUNS_KEY, ['pipeline']]) void qc.invalidateQueries({ queryKey });
        const id = d.fact_id;
        if (d.action === 'added' && id) setFresh((s) => new Set(s).add(id));
      },
      () => {
        for (const queryKey of [['memory'], ['pipeline'], EPISODES_KEY]) void qc.invalidateQueries({ queryKey });
      },
    );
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
    const midnight = new Date(Date.now());
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => void qc.invalidateQueries({ queryKey: RUNS_KEY }), midnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [qc, runs.capped]);

  const report = (r: WriteResult, done: string, verb: FailVerb): boolean => {
    if (r.ok) toast(done);
    else toast(t(`toast.failed.${verb}`, { reason: r.conflict ? t('toast.conflict') : r.message }), { severity: r.conflict ? 'warning' : 'danger' });
    return r.ok;
  };
  const write = {
    confirm: async (f: Fact) => report(await model.confirm(f), t('toast.remembered', { text: f.text }), 'remember'),
    correct: async (f: Fact, text: string) =>
      report(await model.correct(f, text), isCandidate(f) ? t('toast.rememberedEdited', { text }) : t('toast.updated'), 'correct'),
    reject: async (f: Fact) => report(await model.reject(f), t('toast.ignored', { text: f.text }), 'ignore'),
    forget: async (f: Fact, gone: string[]) => report(await model.forget(f, gone), t('toast.deleted', { text: factText(f) }), 'delete'),
    mark: async (f: Fact, mark: 'locked' | 'quiet', on: boolean) =>
      report(
        await model.mark(f, mark, on),
        mark === 'locked'
          ? t(on ? 'toast.locked' : 'toast.unlocked', { text: factText(f) })
          : t(on ? 'toast.quieted' : 'toast.unquieted', { text: factText(f) }),
        mark === 'locked' ? (on ? 'lock' : 'unlock') : on ? 'quiet' : 'unquiet',
      ),
    add: async (text: string, kind: FactKind) => {
      const r = await model.add(text, kind);
      if (!r.ok) toast(t('toast.failed.save', { reason: r.message }), { severity: 'danger' });
      else toast(r.reinforced ? t('toast.reinforced') : t('toast.added'));
      return r.ok;
    },
  };
  const jump = (ev: Evidence) => go(ev.k === 'chat' ? { page: 'chat' } : { page: 'overview', tab: 'tm', date: ev.date, ep: ev.ep });

  // One PUT at a time: a press before agentd answers is dropped.
  const toggling = useRef(false);
  const onRecording = async (on: boolean) => {
    if (toggling.current) return;
    toggling.current = true;
    try {
      const r = await put<{ paused: boolean }>('/memory/paused', { paused: !on });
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
      const code = (e as BridgeError | null)?.code;
      const unsupported = code === 'not_implemented' || code === 'op_not_allowed';
      if (unsupported) setExportOff(t('page.exportUnsupported'));
      toast(t('toast.failed.export', { reason: t(code === 'offline' ? 'toast.exportReason.offline' : unsupported ? 'toast.exportReason.unsupported' : 'toast.exportReason.failed') }), { severity: 'danger' });
    }
  };
  const onClear = () => {
    const of = clearing?.owner ?? null;
    setClearing(null);
    void del<{ facts_deleted: number }>(of ? `/memory?scope=character_facts&character=${encodeURIComponent(of)}` : '/memory?scope=facts')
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
  const any = (facts?.length ?? 0) > 0;
  // GET /memory/export writes the confirmed facts only; 清空 (scope=facts) keeps the name and the birthday.
  const exportable = facts?.some((f) => !isCandidate(f)) ?? false;
  const clearable = facts?.some((f) => f.kind !== 'name' && f.kind !== 'birthday') ?? false;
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
            disabled: offline || !exportable || exportOff != null,
            reason: offline ? t('page.unlinked') : (exportOff ?? t('page.exportNone')),
            onSelect: () => void onExport(),
          },
          ...(clearable ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: t('page.clearMenu'), danger: true, disabled: offline, reason: t('page.unlinked'), onSelect: () => setClearing({ owner }) }] : []),
        ]}
      />
    </>
  );
  const tabs = [
    { id: 'about', label: t('common:nav.profile'), sprite: 'narrate' as const, ...(asks > 0 ? { mark: t('page.pendingMark') } : {}), dormant: profileBlock(plugins)?.reason },
    { id: 'projects', label: t('common:nav.projects'), sprite: 'backpack' as const, dormant: projectsOff[0] ? offReason(projectsOff[0]) : undefined },
    { id: 'activity', label: t('common:nav.recap'), sprite: 'date' as const, guide: plugins.screen_awareness ? 'memory-review' : undefined, dormant: plugins.screen_awareness ? undefined : offReason('screen_awareness') },
    ...(dev ? [{ id: 'pipeline', label: t('page.pipelineTab'), sprite: 'hub' as const }] : []),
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
      interactive={plugins.light_ai && !offline}
      fresh={fresh}
      initialSel={sel}
      q={q}
      write={write}
      onJump={jump}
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
      {view === 'about' && any && (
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
    <div className={styles.page} data-page="memory">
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
        action={view !== 'pipeline' && plugins.light_ai && tools}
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
      {clearing && <ClearCard who={who} facts={facts?.filter((f) => f.kind !== 'name' && f.kind !== 'birthday') ?? []} onCancel={() => setClearing(null)} onConfirm={onClear} />}
    </div>
  );
}
