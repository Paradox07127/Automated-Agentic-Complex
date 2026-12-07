import { useQuery } from '@tanstack/react-query';
import { request } from '../bridge/agentd';
import { appNow } from '../bridge/clock';
import { fromDelivery, fromFact, fromLedgerTask, fromTaskRow, mergeTasks, type Delivery, type Fact, type Task, type WireFact, type WireLedgerTask, type WireTaskRow } from '../domain';
import type { HotkeyLabels } from '../domain/hotkeys';
import i18next from '../i18n';
import { settingPath } from '../pages/settings/groups';
import { stoppable as canStop } from '../pages/tasks/model';
import type { DesktopOp } from './desktopOps';
import { isDevMode } from './devMode';
import { pageTitle, type NavTarget, type PageId } from './nav';
import { DEFAULT_PLUGINS, getPlugins, usePlugins, type PluginId, type PluginState } from './plugins';
import { offReason, routeOff } from './switches';
import type { IconName } from '../ui/Icon';
import type { PageRoute } from './types';

/** What ⌘K searches, read through the bridge from the same endpoints the pages use. */
export interface PaletteIndex {
  tasks: Task[];
  deliveries: Delivery[];
  facts: Fact[];
  /** Paths that did not answer 200, so the search says what it could not look in. */
  missing: string[];
}

async function read<T>(path: string, missing: string[]): Promise<T | null> {
  const res = await request<T>('GET', path);
  if (res.status === 200 && res.body) return res.body;
  missing.push(path);
  return null;
}

export async function loadPaletteIndex(): Promise<PaletteIndex> {
  const missing: string[] = [];
  // Tasks exist only with 派发任务与定时任务 on.
  const agent = getPlugins().personal_agent;
  const [role, other, memory] = await Promise.all([
    agent ? read<{ tasks: WireTaskRow[] }>('/agent/tasks', missing) : null,
    agent ? read<{ tasks: WireLedgerTask[] }>('/tasks', missing) : null,
    read<{ facts: WireFact[] }>('/memory', missing),
  ]);
  const rows = role?.tasks ?? [];
  const ledger = other?.tasks ?? [];
  return {
    tasks: mergeTasks(
      rows.map((r) => fromTaskRow(r, ledger.find((l) => l.task_id === r.task_id))),
      ledger.map(fromLedgerTask),
    ),
    deliveries: rows.flatMap((r) => (r.delivery ? [fromDelivery(r.delivery)] : [])),
    facts: (memory?.facts ?? []).map((f) => fromFact(f, appNow())),
    missing,
  };
}

export function usePaletteIndex() {
  return useQuery({ queryKey: ['cmd-palette', usePlugins().personal_agent], queryFn: loadPaletteIndex, staleTime: 30_000 });
}

export type PaletteRun =
  | { kind: 'nav'; target: NavTarget }
  | { kind: 'stop'; task: Task }
  | { kind: 'desktop'; op: DesktopOp }
  /** Needs a native op this shell does not have, or a plug-in that is off: shown disabled with the reason, sends nothing. */
  | { kind: 'off'; reason: string }
  | { kind: 'quiet' }
  | { kind: 'recheck' };

export interface PaletteItem {
  key: string;
  /** The group's heading: pages, search hits or actions. */
  group: string;
  label: string;
  /** Pages: the page's icon before the label. */
  icon?: IconName;
  /** What the item is or does; empty for pages. */
  hint: string;
  /** Key chord shown as a key cap. */
  shortcut?: string;
  run: PaletteRun;
}

const MAX_HITS = 5;

/** The task page's rule, without own sessions (the index has none); a task stops through its job, its character ledger row or its run. */
const stoppable = (t: Task) =>
  canStop(t, { sessions: [] }) && (t.id.startsWith('job:') || (t.target === 'character' && t.task_id != null) || t.run_id != null);

const desktop = (op: DesktopOp, hint: string, off: Partial<Record<DesktopOp, string>>) => {
  const reason = off[op];
  return reason ? { hint: reason, run: { kind: 'off' as const, reason } } : { hint, run: { kind: 'desktop' as const, op } };
};

/** An action whose plug-in is off: listed, disabled with its 已关闭 reason. */
const closed = (id: PluginId) => ({ hint: offReason(id), run: { kind: 'off' as const, reason: offReason(id) } });

/** MMD is a pane of 角色, listed after it. */
const mmdPage = (group: string): PaletteItem => ({ key: 'page-mmd', group, label: 'MMD', icon: 'radio', hint: '', run: { kind: 'nav', target: { page: 'character', pane: 'mmd' } } });

/** Items in display order: pages, then search hits (only with a query), then actions; `off` says which desktop ops this shell lacks, `keys` the saved hotkeys, `plugins` which pages and actions are 已关闭. */
export function paletteItems(
  query: string,
  routes: PageRoute[],
  index: PaletteIndex | undefined,
  off: Partial<Record<DesktopOp, string>> = {},
  keys: HotkeyLabels = {},
  plugins: PluginState = DEFAULT_PLUGINS,
): PaletteItem[] {
  const q = query.trim().toLowerCase();
  const has = (text: string) => !q || text.toLowerCase().includes(q);
  const t = i18next.t;
  const pageGroup = t('shell:palette.groups.pages');
  const actionGroup = t('shell:palette.groups.actions');
  const searchGroup = t('common:actions.search');
  const pages: PaletteItem[] = routes
    .filter((r) => r.nav !== false && (!r.devOnly || isDevMode()))
    .flatMap((r): PaletteItem[] => [
      ...(has(`${pageTitle(r)} ${r.en} ${r.id}`)
        ? [{ key: `page-${r.id}`, group: pageGroup, label: pageTitle(r), ...(r.icon ? { icon: r.icon } : {}), hint: routeOff(r, plugins) ? t('common:status.off') : '', shortcut: r.hotkey, run: { kind: 'nav' as const, target: { page: r.id as PageId } } }]
        : []),
      ...(r.id === 'character' && has(t('shell:palette.mmdWords')) ? [mmdPage(pageGroup)] : []),
    ]);
  const actions: PaletteItem[] = [
    { key: 'quick-input', group: actionGroup, label: t('shell:palette.quickInput.label'), shortcut: keys.hk_quick, words: t('shell:palette.quickInput.words'), ...desktop('quickInput', t('shell:palette.quickInput.hint'), off) },
    { key: 'look', group: actionGroup, label: t('plugins:screen_reading'), shortcut: keys.hk_look, words: t('shell:palette.look.words'), ...(plugins.screen_reading ? desktop('look', t('shell:palette.look.hint'), off) : closed('screen_reading')) },
    { key: 'quiet', group: actionGroup, label: t('shell:palette.quiet.label'), hint: t('shell:palette.quiet.hint'), words: t('shell:palette.quiet.words'), run: { kind: 'quiet' as const } },
    { key: 'recheck', group: actionGroup, label: t('shell:palette.recheck.label'), words: t('shell:palette.recheck.words'), ...(plugins.harness_bridge ? { hint: settingPath('kernel'), run: { kind: 'recheck' as const } } : closed('harness_bridge')) },
    ...(index?.tasks ?? []).filter(stoppable).map((task) => ({
      key: `stop-${task.id}`,
      group: actionGroup,
      label: t('shell:palette.stopTask.label', { title: task.title }),
      hint: t('shell:palette.stopTask.hint'),
      words: t('shell:palette.stopTask.words'),
      run: { kind: 'stop' as const, task },
    })),
    // After the task stops, so 「停止」 still lands on a task first.
    { key: 'stop-speech', group: actionGroup, label: t('shell:palette.stopSpeech.label'), words: t('shell:palette.stopSpeech.words'), ...desktop('stopSpeech', t('shell:palette.stopSpeech.hint'), off) },
  ]
    .filter((a) => has(`${a.label} ${a.words}`))
    .map(({ words: _words, ...a }) => a);
  if (!q || !index) return [...pages, ...actions];
  const taskTitle = (id: string) => index.tasks.find((t) => t.id === id)?.title ?? id;
  const tasks: PaletteItem[] = index.tasks
    .filter((t) => has(t.title))
    .slice(0, MAX_HITS)
    .map((task) => ({ key: `task-${task.id}`, group: searchGroup, label: task.title, hint: t('common:nav.tasks'), run: { kind: 'nav', target: { page: 'tasks', sel: task.id } } }));
  const facts: PaletteItem[] = index.facts
    .filter((f) => has(f.text))
    .slice(0, MAX_HITS)
    .map((f) => ({ key: `fact-${f.id}`, group: searchGroup, label: f.text, hint: t('common:nav.memory'), run: { kind: 'nav', target: { page: 'memory', view: 'about', sel: f.id } } }));
  const deliveries: PaletteItem[] = index.deliveries
    .filter((d) => has(`${taskTitle(d.task_id)} ${d.artifacts.map((a) => a.name).join(' ')}`))
    .slice(0, MAX_HITS)
    .map((d) => ({
      key: `dlv-${d.id}`,
      group: searchGroup,
      label: `${taskTitle(d.task_id)} v${d.version}`,
      hint: t('shell:palette.delivery', { count: d.artifacts.length }),
      run: { kind: 'nav', target: { page: 'tasks', sel: d.task_id } },
    }));
  return [...pages, ...tasks, ...facts, ...deliveries, ...actions];
}
