import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { AgentdCallError, del, get, put } from '../../bridge/agentd';
import type { MemoryTasksResponse } from '../../bridge/agentd-routes.generated';
import type { BridgeError } from '../../bridge/protocol';
import { dropRecordReads } from '../../data/accessReset';
import { EPISODES_KEY } from '../../data/episodes';
import { characterMemoryOwner, FACTS_KEY, factsKey, useMemory, type MemoryView } from '../../data/memory';
import { formatClock, type Fact, type FactKind } from '../../domain';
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

  const owner = params.get('owner');
  const plugins = usePlugins();
  const mem = useMemory({ owner, enabled: plugins.light_ai && state !== 'loading' && state !== 'error' });
  const roster = useQuery({ queryKey: ['character', 'list'], queryFn: () => getBridge().character.list(), enabled: owner != null });
  const who = owner ? (roster.data?.find((c) => c.id === owner)?.name ?? '这个角色') : null;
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
        if (e.event === 'reset') for (const queryKey of [['memory'], EPISODES_KEY]) void qc.invalidateQueries({ queryKey });
        if (e.event !== 'memory') return;
        let d: { action?: string; fact_id?: string };
        try {
          d = JSON.parse(e.data) as typeof d;
        } catch {
          d = {};
        }
        void qc.invalidateQueries({ queryKey: FACTS_KEY });
        // Any change but an add redacts every run's quotes in agentd (memory.py `_redact_agent_journal`).
        if (d.action !== 'added') for (const queryKey of EVIDENCE_KEYS) void qc.invalidateQueries({ queryKey });
        if (d.action === 'extracted') void qc.invalidateQueries({ queryKey: RUNS_KEY });
        if (d.action === 'added' && d.fact_id) setFresh((s) => new Set(s).add(d.fact_id ?? ''));
      },
      () => {
        for (const queryKey of [['memory'], EPISODES_KEY]) void qc.invalidateQueries({ queryKey });
      },
    );
  }, [qc, anyPlugin]);

  const report = (r: WriteResult, done: string, verb: string): boolean => {
    toast(r.ok ? done : r.conflict ? `未能${verb}：已在其他位置更新，已重新读取` : `未能${verb}：${r.message}`);
    return r.ok;
  };
  const write = {
    confirm: async (f: Fact) => report(await model.confirm(f), `已记住：${f.text}`, '记住'),
    correct: async (f: Fact, text: string) => {
      // agentd retires every fact citing the same observation summary with the corrected one (memory.py `_tombstone`).
      let gone: string[];
      try {
        gone = await readCascade(f);
      } catch (e) {
        toast(`未能修改：${errorText(e)}`);
        return false;
      }
      if (gone.length > 0 && !(await new Promise<boolean>((done) => setFixing({ fact: f, gone, done })))) return false;
      return report(await model.correct(f, text, gone), isCandidate(f) ? `已按修改内容记住：${text}` : '已更新记忆，后续对话将按新内容生效', '修改');
    },
    reject: async (f: Fact) => report(await model.reject(f), `已忽略：${f.text}`, '忽略'),
    forget: async (f: Fact, gone: string[]) => report(await model.forget(f, gone), `已删除：${factText(f)}`, '删除'),
    mark: async (f: Fact, mark: 'locked' | 'quiet', on: boolean) =>
      report(
        await model.mark(f, mark, on),
        mark === 'locked' ? `${on ? '已锁定' : '已解锁'}：${factText(f)}` : on ? `已设为不再提及：${factText(f)} │ 记忆仍保留` : `已恢复提及：${factText(f)}`,
        mark === 'locked' ? (on ? '锁定' : '解锁') : on ? '设为不再提及' : '恢复提及',
      ),
    add: async (text: string, kind: FactKind) => {
      const r = await model.add(text, kind);
      toast(!r.ok ? `未能保存：${r.message}` : r.reinforced ? '已存在该条记忆，已强化权重' : '已新增 1 条记忆 │ 来源「用户陈述」');
      return r.ok;
    },
  };
  const jump = (k: 'chat' | 'obs') => go(k === 'chat' ? { page: 'chat' } : { page: 'overview', focus: 'timeline' });

  const onRecording = async (on: boolean) => {
    try {
      const r = await put<{ paused: boolean }>('/memory/paused', { paused: !on });
      setPausedDemo(false);
      qc.setQueryData<MemoryView>(factsKey(owner), (d) => d && { ...d, recording: !r.paused });
      toast(r.paused ? '已暂停记录新记忆，既有记忆仍正常使用' : '已恢复记忆记录');
    } catch (e) {
      toast(`未能切换状态：${errorText(e)}`);
    }
  };
  const onExport = async () => {
    try {
      const path = owner ? `/memory/export?owner=${characterMemoryOwner(owner)}` as const : '/memory/export';
      const saved = await getBridge().files.saveAgentdExport({ path, suggestedName: '记忆.json' });
      toast(saved ? (who ? `已导出 ${who} 的记忆` : '已导出全部记忆') : '已取消导出');
    } catch (e) {
      const code = (e as BridgeError | null)?.code;
      if (code === 'not_implemented' || code === 'op_not_allowed') setExportOff('当前窗口不支持保存文件');
      toast(code === 'offline' ? '未能导出：后台服务已断开' : code === 'not_implemented' || code === 'op_not_allowed' ? '未能导出：当前窗口不支持保存文件' : '未能导出：文件保存失败');
    }
  };
  const onClear = () => {
    setClearing(false);
    void del<{ facts_deleted: number }>(owner ? `/memory?scope=character_facts&character=${encodeURIComponent(owner)}` : '/memory?scope=facts')
      .then((r) => toast(who ? `已清空 ${who} 的 ${r.facts_deleted} 条记忆` : `已清空 ${r.facts_deleted} 条记忆（称呼与生日保留）`))
      .catch((e: unknown) => toast(`未能清空：${errorText(e)}`))
      // A cleared fact also retires the episodes it cites.
      .finally(() => dropRecordReads(qc));
  };

  // `?demo=disconnected`: agentd is gone while the page keeps the facts it read.
  const offline = demo === 'disconnected' || (mem.error instanceof AgentdCallError && mem.error.code === 'offline');
  const memError = state === 'error' ? '记忆库正在被另一个进程写入' : mem.isError && !mem.data && !offline ? errorText(mem.error) : null;
  const asks = facts?.filter(isCandidate).length ?? 0;
  const lastRun = empty ? null : runs.pending ? undefined : runs.lastAt;
  const any = (facts?.length ?? 0) > 0;
  const actions = (
    <>
      {dev && (
        <Btn size="sm" variant="text" onClick={() => go({ page: 'memory', view: 'pipeline', station: 'mem' })}>
          整理记录 ›
        </Btn>
      )}
      <Menu
        label="管理"
        align="right"
        items={[
          { kind: 'item', label: who ? `导出 ${who} 的记忆` : '导出全部记忆', disabled: !any || exportOff != null, reason: exportOff ?? '尚无可导出的记忆', onSelect: () => void onExport() },
          ...(any ? [{ kind: 'sep' as const }, { kind: 'item' as const, label: '清空记忆…', danger: true, onSelect: () => setClearing(true) }] : []),
        ]}
      />
    </>
  );
  const tabs = [
    { id: 'about', label: '档案', icon: 'file' as const, ...(asks > 0 && view !== 'about' ? { mark: '有待处理' } : {}) },
    { id: 'projects', label: '项目', icon: 'folder' as const },
    { id: 'activity', label: '回顾', icon: 'history' as const, guide: plugins.screen_awareness ? 'memory-review' : undefined },
    ...(dev ? [{ id: 'pipeline', label: '管线', icon: 'hub' as const }] : []),
  ];
  const projects = (
    <Projects
      tasks={empty || !plugins.daily_brief ? [] : work.data}
      error={work.isError ? errorText(work.error) : null}
      onRetry={() => void work.refetch()}
      initialQ={q}
      onSession={(id) => go({ page: 'tasks', sel: id })}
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
      {recording ? '记录中' : '已暂停记录'}
      {lastRun !== undefined && (
        <small data-fold="1">
          {runs.capped && !empty ? (
            <span className={styles.capped} title="可在「设置 › 内核 › 用量上限」中调整">
              <i aria-hidden="true" />
              因用量上限暂停
            </span>
          ) : lastRun != null ? (
            <>
              上次整理 <span className="num">{formatClock(lastRun)}</span>
            </>
          ) : (
            '尚未整理'
          )}
        </small>
      )}
    </span>
  );

  return (
    <div className={styles.page} data-page="memory">
      <PageHeaderSlot
        sub={roster.data?.find((c) => c.id === owner)?.name}
        tabs={tabs.length > 1 && <Tabs label="记忆视图" keys={false} value={view} onChange={(id) => setPicked(id as View)} tabs={tabs} />}
        right={view !== 'pipeline' && plugins.light_ai && rec}
        action={
          view !== 'pipeline' && !offline && plugins.light_ai && (
            recording ? (
              <Btn size="sm" variant="secondary" onClick={() => void onRecording(false)}>
                暂停记录
              </Btn>
            ) : (
              <Btn size="sm" variant="secondary" tail="play" onClick={() => void onRecording(true)}>
                恢复记录
              </Btn>
            )
          )
        }
      />
      {view === 'pipeline' ? (
        <PipelineView />
      ) : view === 'projects' ? (
        !plugins.daily_brief ? (
          <Off plugin="daily_brief" title="每日简报" reason="已在「设置 › 感知」中关闭「每日简报」，暂不整理工作项目。">
            {projects}
          </Off>
        ) : (
          projects
        )
      ) : view === 'activity' ? (
        plugins.screen_awareness ? (
          <Review />
        ) : (
          <Off plugin="screen_awareness" title="屏幕感知" reason="已在「设置 › 感知」中关闭「屏幕感知」，不读取屏幕内容且不整理工作片段。">
            <Review reads={false} />
          </Off>
        )
      ) : !plugins.light_ai ? (
        <Off plugin="light_ai" group="kernel" title="AI 对话" reason="已在「设置 › 内核」中关闭「AI 对话」，暂不记录或整理个人记忆。">
          {archive}
        </Off>
      ) : offline ? (
        <Unlinked title="后台服务" reason="后台服务已断开，无法读取或写入记忆；请重启后台服务后恢复。">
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
