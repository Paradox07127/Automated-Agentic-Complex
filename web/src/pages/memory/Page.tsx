import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, get, put } from '../../bridge/agentd';
import type { MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import type { BridgeError } from '../../bridge/protocol';
import { dropRecordReads } from '../../data/accessReset';
import { EPISODES_KEY } from '../../data/episodes';
import { characterMemoryOwner, FACTS_KEY, factsKey, useMemory, type MemoryView } from '../../data/memory';
import { dayKey, formatClock, type Fact, type FactKind } from '../../domain';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { usePlugins } from '../../shell/plugins';
import { toast } from '../../shell/toast';
import { Btn, Menu, Tabs } from '../../ui';
import { PipelineView } from '../pipeline/Page';
import { pageNow, useGo, usePageParams } from './api';
import { Archive } from './Archive';
import { EVIDENCE_KEYS, RUNS_KEY, useLastConsolidation } from './data';
import { errorText } from './errors';
import { factText, isCandidate, SRC, SRC_ORDER } from './model';
import { ClearCard, CorrectCard } from './Papers';
import { Off, Unlinked } from './Power';
import { Projects } from './Projects';
import { Review } from './Review';
import { readCascade, useFacts, type WriteResult } from './useFacts';
import styles from './Page.module.css';

type View = 'about' | 'projects' | 'activity' | 'pipeline';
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
 * 记忆：页签 档案（默认）/ 项目 / 回顾，开发者模式里加 管线；插件关着的页签照常在，选中后整页已关闭。
 * 顶栏是记录状态和暂停（管线换上它自己的读数），底栏是各页签自己的键位说明和操作。
 */
export function MemoryPage() {
  const { state, demo, still } = useDemo();
  const params = usePageParams();
  const go = useGo();
  const qc = useQueryClient();
  const now = pageNow();

  const { t } = useTranslation(['memory', 'common', 'plugins']);
  const owner = params.get('owner');
  const plugins = usePlugins();
  const mem = useMemory({ owner, enabled: plugins.light_ai && state !== 'loading' && state !== 'error' });
  const roster = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled: owner != null });
  const who = owner ? (roster.data?.find((c) => c.id === owner)?.name ?? t('page.thisOperator')) : null;
  const runs = useLastConsolidation(plugins.light_ai && (state == null || state === 'error'));
  const empty = state === 'empty';
  const work = useQuery({
    queryKey: ['memory', 'tasks'],
    queryFn: async () => (await get<MemoryTasksResponse>('/memory/tasks?status=active,parked,done,uncertain')).tasks,
    enabled: state !== 'loading' && !empty && plugins.daily_brief,
  });
  const dev = useDevMode();
  // A disabled read still returns what it cached while AI 对话 was on.
  const facts = useMemo(() => (empty ? [] : plugins.light_ai ? mem.data?.facts : undefined), [empty, plugins.light_ai, mem.data]);
  const model = useFacts(facts ?? [], owner);
  const [pausedDemo, setPausedDemo] = useState(demo === 'paused');
  const recording = !pausedDemo && (mem.data?.recording ?? true);

  const [picked, setPicked] = useState<View | null>(viewParam(params));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [clearing, setClearing] = useState(false);
  const [fixing, setFixing] = useState<{ fact: Fact; gone: string[]; done: (go: boolean) => void } | null>(null);
  const [exportOff, setExportOff] = useState<string | null>(null);
  const view: View = picked === 'pipeline' && !dev ? 'about' : (picked ?? 'about');
  const sel = params.get('sel');
  const q = params.get('q') ?? srcQuery(params.get('src')) ?? '';

  useEffect(() => setPicked(viewParam(params)), [params]);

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
        if (d.action !== 'added') for (const queryKey of EVIDENCE_KEYS) void qc.invalidateQueries({ queryKey });
        if (d.action === 'extracted') for (const queryKey of [RUNS_KEY, ['pipeline']]) void qc.invalidateQueries({ queryKey });
        if (d.action === 'added' && d.fact_id) setFresh((s) => new Set(s).add(d.fact_id ?? ''));
      },
      () => {
        for (const queryKey of [['memory'], ['pipeline'], EPISODES_KEY]) void qc.invalidateQueries({ queryKey });
      },
    );
  }, [qc, anyPlugin]);

  // The daily caps reset at agentd's local midnight (usage.py `_day`), with no event; read 上次整理 again then.
  useEffect(() => {
    if (!runs.capped) return;
    const midnight = new Date(Date.now());
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => void qc.invalidateQueries({ queryKey: RUNS_KEY }), midnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [qc, runs.capped]);

  const report = (r: WriteResult, done: string, verb: FailVerb): boolean => {
    toast(r.ok ? done : t(`toast.failed.${verb}`, { reason: r.conflict ? t('toast.conflict') : r.message }));
    return r.ok;
  };
  const write = {
    confirm: async (f: Fact) => report(await model.confirm(f), t('toast.remembered', { text: f.text }), 'remember'),
    correct: async (f: Fact, text: string) => {
      // agentd retires every fact citing the same observation summary with the corrected one (memory.py `_tombstone`).
      let gone: string[];
      try {
        gone = await readCascade(f);
      } catch (e) {
        toast(t('toast.failed.correct', { reason: errorText(e) }));
        return false;
      }
      if (gone.length > 0 && !(await new Promise<boolean>((done) => setFixing({ fact: f, gone, done })))) return false;
      return report(await model.correct(f, text, gone), isCandidate(f) ? t('toast.rememberedEdited', { text }) : t('toast.updated'), 'correct');
    },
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
      toast(!r.ok ? t('toast.failed.save', { reason: r.message }) : r.reinforced ? t('toast.reinforced') : t('toast.added'));
      return r.ok;
    },
  };
  const jump = (k: 'chat' | 'obs') => go(k === 'chat' ? { page: 'chat' } : { page: 'overview', focus: 'timeline' });

  const onRecording = async (on: boolean) => {
    try {
      const r = await put<{ paused: boolean }>('/memory/paused', { paused: !on });
      setPausedDemo(false);
      qc.setQueryData<MemoryView>(factsKey(owner), (d) => d && { ...d, recording: !r.paused });
      toast(r.paused ? t('toast.paused') : t('toast.resumed'));
    } catch (e) {
      toast(t('toast.failed.toggle', { reason: errorText(e) }));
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
      toast(t('toast.failed.export', { reason: t(code === 'offline' ? 'toast.exportReason.offline' : unsupported ? 'toast.exportReason.unsupported' : 'toast.exportReason.failed') }));
    }
  };
  const onClear = () => {
    setClearing(false);
    void del<{ facts_deleted: number }>(owner ? `/memory?scope=character_facts&character=${encodeURIComponent(owner)}` : '/memory?scope=facts')
      .then((r) => toast(who ? t('toast.clearedOne', { who, count: r.facts_deleted }) : t('toast.clearedAll', { count: r.facts_deleted })))
      .catch((e: unknown) => toast(t('toast.failed.clear', { reason: errorText(e) })))
      // A cleared fact also retires the episodes it cites.
      .finally(() => dropRecordReads(qc));
  };

  // `?demo=disconnected`: agentd is gone while the page keeps the facts it read.
  const offline = demo === 'disconnected' || (mem.error instanceof AgentdCallError && mem.error.code === 'offline');
  const memError = state === 'error' ? t('page.storeBusy') : mem.isError && !mem.data && !offline ? errorText(mem.error) : null;
  const asks = facts?.filter(isCandidate).length ?? 0;
  const lastRun = empty ? null : runs.pending ? undefined : runs.lastAt;
  const any = (facts?.length ?? 0) > 0;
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
          { kind: 'item', label: who ? t('page.exportOne', { who }) : t('page.exportAll'), disabled: !any || exportOff != null, reason: exportOff ?? t('page.exportNone'), onSelect: () => void onExport() },
          ...(any ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: t('page.clearMenu'), danger: true, onSelect: () => setClearing(true) }] : []),
        ]}
      />
    </>
  );
  const tabs = [
    { id: 'about', label: t('common:nav.profile'), icon: 'file' as const, ...(asks > 0 && view !== 'about' ? { mark: t('page.pendingMark') } : {}) },
    { id: 'projects', label: t('common:nav.projects'), icon: 'folder' as const },
    { id: 'activity', label: t('common:nav.recap'), icon: 'history' as const, guide: plugins.screen_awareness ? 'memory-review' : undefined },
    ...(dev ? [{ id: 'pipeline', label: t('page.pipelineTab'), icon: 'hub' as const }] : []),
  ];
  const projects = (
    <Projects
      tasks={empty || !plugins.daily_brief ? [] : work.data}
      error={work.isError ? errorText(work.error) : null}
      onRetry={() => void work.refetch()}
      initialQ={q}
      onSession={(id, at) => go({ page: 'overview', tab: 'tm', date: dayKey(at), sum: id })}
    />
  );
  const archive = (
    <Archive
      key={sel ?? ''}
      facts={facts}
      error={memError}
      onRetry={() => void mem.refetch()}
      now={now}
      still={still}
      fresh={fresh}
      initial={{ sel, q }}
      write={write}
      onJump={jump}
      onChat={() => go({ page: 'chat' })}
      tabbed={tabs.length > 1}
      actions={actions}
    />
  );
  const rec = (
    <span className={styles.rec} role="status" data-off={!recording || undefined}>
      <i aria-hidden="true" />
      {recording ? t('page.recording') : t('page.recordingPaused')}
      {lastRun !== undefined &&
        (runs.capped && !empty ? (
          <span className={styles.capped} title={t('page.cappedTitle')}>
            <i aria-hidden="true" />
            {t('page.capped')}
          </span>
        ) : (
          <small data-fold="1">
            {lastRun != null ? (
              <Trans t={t} i18nKey="page.lastRun" values={{ time: formatClock(lastRun) }} components={{ num: <span className="num" /> }} />
            ) : (
              t('page.neverRun')
            )}
          </small>
        ))}
    </span>
  );

  return (
    <div className={styles.page} data-page="memory">
      <PageHeaderSlot
        sub={roster.data?.find((c) => c.id === owner)?.name}
        tabs={tabs.length > 1 && <Tabs label={t('page.viewTabs')} keys={false} value={view} onChange={(id) => setPicked(id as View)} tabs={tabs} />}
        right={view !== 'pipeline' && plugins.light_ai && rec}
        action={
          view !== 'pipeline' && !offline && plugins.light_ai && (
            recording ? (
              <Btn size="sm" variant="secondary" onClick={() => void onRecording(false)}>
                {t('page.pause')}
              </Btn>
            ) : (
              <Btn size="sm" variant="secondary" onClick={() => void onRecording(true)}>
                {t('page.resume')}
              </Btn>
            )
          )
        }
      />
      {view === 'pipeline' ? (
        <PipelineView />
      ) : view === 'projects' ? (
        !plugins.daily_brief ? (
          <Off plugin="daily_brief" title={t('plugins:daily_brief')} reason={t('page.off.daily_brief')}>
            {projects}
          </Off>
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
      ) : !plugins.light_ai ? (
        <Off plugin="light_ai" group="kernel" title={t('plugins:light_ai')} reason={t('page.off.light_ai')}>
          {archive}
        </Off>
      ) : offline ? (
        <Unlinked title={t('page.unlinkedTitle')} reason={t('page.unlinked')}>
          {archive}
        </Unlinked>
      ) : (
        archive
      )}
      {clearing && <ClearCard who={who} count={facts?.filter((f) => f.kind !== 'name' && f.kind !== 'birthday').length ?? 0} onCancel={() => setClearing(false)} onConfirm={onClear} />}
      {fixing && (
        <CorrectCard
          fact={fixing.fact}
          gone={fixing.gone.map((id) => facts?.find((f) => f.id === id) ?? null)}
          onCancel={() => {
            setFixing(null);
            fixing.done(false);
          }}
          onConfirm={() => {
            setFixing(null);
            fixing.done(true);
          }}
        />
      )}
    </div>
  );
}
