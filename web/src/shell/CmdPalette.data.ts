import { useQuery } from '@tanstack/react-query';
import { request } from '../bridge/agentd';
import type { AgentTasksResponse, ConversationsResponse, MemoryResponse } from '../bridge/agentd-routes.generated';
import { appNow } from '../bridge/clock';
import { effectiveState, fromDelivery, fromFact, fromLedgerTask, fromSession, fromTaskRow, mergeTasks, topicTitle, type Delivery, type Fact, type Task, type WireConversation, type WireLedgerTask, type WireSession } from '../domain';
import type { HotkeyLabels } from './hotkeys';
import i18next from '../i18n';
import { settingPath } from '../domain/pageTabs';
import { stoppable as canStop } from '../domain';
import type { DesktopOp } from './desktopOps';
import { RIGHT, rightBlock } from '../pages/home/rightKeys';
import { type PluginId, PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pageTitle, type NavTarget, type PageId } from './nav';
import { getPlugins, usePlugins, type PluginState } from './plugins';
import type { ActionInput, PluginAction } from './pluginTable';
import { kernelOff, offReason, PLUGIN_OPEN, pluginBlock, routeBlock, unmetRequires, type Blocked } from './switches';
import type { CodexOpenDetail } from '../features/codex/types';
import type { IconName } from '../ui/Icon';
import type { KitGlyphName } from '../ui/game/KitGlyph';
import type { PageRoute } from './types';

/** What ⌘K searches, read through the bridge from the same endpoints the pages use. */
export interface PaletteIndex {
  tasks: Task[];
  deliveries: Delivery[];
  facts: Fact[];
  /** The topics of the character on the desktop. */
  conversations: WireConversation[];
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
  // Each read only while agentd serves it: the task routes need personal_agent with its prerequisite; GET /memory needs no plug-in.
  const plugins = getPlugins();
  const tasksRun = !pluginBlock('personal_agent', plugins);
  const [role, other, own, memory, topics] = await Promise.all([
    tasksRun ? read<AgentTasksResponse>('/agent/tasks', missing) : null,
    tasksRun ? read<{ tasks: WireLedgerTask[] }>('/tasks', missing) : null,
    plugins.coding_sessions ? read<{ sessions: WireSession[] }>('/sessions', missing) : null,
    read<MemoryResponse>('/memory', missing),
    pluginBlock('light_ai', plugins) ? null : read<ConversationsResponse>('/conversations', missing),
  ]);
  const rows = role?.tasks ?? [];
  const ledger = other?.tasks ?? [];
  const byId = new Map<string | null, WireLedgerTask>(ledger.map((l) => [l.task_id, l]));
  return {
    tasks: mergeTasks(
      rows.map((r) => fromTaskRow(r, byId.get(r.task_id))),
      ledger.map(fromLedgerTask),
      // Another tool's session is no task the tasks page opens.
      (own?.sessions ?? []).filter((s) => s.own).map(fromSession),
    ),
    deliveries: rows.flatMap((r) => (r.delivery ? [fromDelivery(r.delivery)] : [])),
    facts: (memory?.facts ?? []).map((f) => fromFact(f, appNow())),
    conversations: (topics?.conversations ?? []).map((c) => ({ ...c, title: topicTitle(c.title) })),
    missing,
  };
}

export function usePaletteIndex() {
  const plugins = usePlugins();
  return useQuery({ queryKey: ['cmd-palette', !pluginBlock('personal_agent', plugins), plugins.coding_sessions, plugins.light_ai, !pluginBlock('light_ai', plugins)], queryFn: loadPaletteIndex, staleTime: 30_000 });
}

export type PaletteRun =
  | { kind: 'nav'; target: NavTarget }
  | { kind: 'stop'; task: Task }
  | { kind: 'desktop'; op: DesktopOp }
  /** Needs a native op this shell does not have, or a plug-in that is off: shown disabled with the reason, sends nothing. */
  | { kind: 'off'; reason: string }
  | { kind: 'quiet' }
  | { kind: 'quietEnd' }
  | { kind: 'recheck' }
  /** Saves a plug-in's switch as its card on 功能 does, `with` (prerequisites to turn on) saved with it. */
  | { kind: 'plugin'; id: PluginId; on: boolean; with: PluginId[] }
  /** The query as the user's line in her current topic. */
  | { kind: 'ask'; text: string }
  /** The query as a background task. */
  | { kind: 'dispatch'; text: string }
  /** Opens the embedded Endfield Codex & System Notice modal, optionally jumping to a specific tab/entry/guide. */
  | { kind: 'codex'; detail?: CodexOpenDetail }
  /** A user plug-in's action, the query's words after its name as its typed line. */
  | { kind: 'pluginAction'; plugin: string; action: string; name: string; inputs: readonly ActionInput[]; text: string };

export interface PaletteItem {
  key: string;
  /** The group's heading: pages, search hits, actions or 直接做. */
  group: string;
  label: string;
  /** The icon before the label: a page's, or the kind of a search hit or 直接做 row. */
  icon?: IconName | KitGlyphName;
  /** A user plug-in's action: its plug-in's own icon, or null for the magnifier; in place of `icon`. */
  pluginIcon?: string | null;
  /** What the item is or does; empty for pages. */
  hint: string;
  /** Key chord shown as a key cap. */
  shortcut?: string;
  run: PaletteRun;
}

const MAX_HITS = 5;

/** 重新运行首次设置's row in 设置 › 关于, where its one confirm is. */
export const ONBOARDING_ROW: NavTarget = { page: 'settings', group: 'about', item: 'onb' };

/** The task page's rule, without own sessions' turn states (the index keeps their tasks only); a task stops through its job, its
 *  character ledger row or its run. */
const stoppable = (t: Task) =>
  canStop(t, { sessions: [] }) && (t.id.startsWith('job:') || (t.target === 'character' && t.task_id != null) || t.run_id != null);

const desktop = (op: DesktopOp, hint: string, off: Partial<Record<DesktopOp, string>>) => {
  const reason = off[op];
  return reason ? { hint: reason, run: { kind: 'off' as const, reason } } : { hint, run: { kind: 'desktop' as const, op } };
};

/** An action that cannot be used: listed, disabled with its reason. */
const closed = (reason: string) => ({ hint: reason, run: { kind: 'off' as const, reason } });

/** `ok` unless `b` keeps it from use, else closed with its reason. */
const blocked = <T,>(b: Blocked | undefined, ok: () => T) => (b ? closed(b.reason) : ok());

/** A place inside a page that ⌘K opens: 主页's right-hand keys that open a page, then the 角色 panes they leave out. */
interface Place {
  id: string;
  title: string;
  icon: IconName;
  to: NavTarget;
  /** What keeps it from use: its plug-in off, or for 档案 「AI 对话」 itself off. */
  block?: (plugins: PluginState) => Blocked | undefined;
  dev?: true;
}

const pane = (id: string, title: () => string, icon: IconName, to: NavTarget, plugin?: PluginId): Place => ({
  id,
  icon,
  to,
  ...(plugin ? { block: (plugins: PluginState) => pluginBlock(plugin, plugins) } : {}),
  get title() {
    return title();
  },
});

/** 主页's RIGHT keys with a page (功能 is a page of its own here), then 声线 and 视频动捕. */
const places = (): Place[] => [
  ...RIGHT.flatMap((k): Place[] => (k.to && k.to.page !== 'features' ? [{ id: k.id, title: k.title, icon: k.icon, to: k.to, block: (plugins: PluginState) => rightBlock(k, plugins), ...(k.dev ? { dev: true as const } : {}) }] : [])),
  pane('voice', () => i18next.t('common:nav.voice'), 'voice', { page: 'character', pane: 'voice' }, 'voice'),
  pane('mocap', () => i18next.t('surfaces:ring.goMocap'), 'eye', { page: 'character', pane: 'mmd', view: 'mocap' }, 'motion_capture'),
];

/** Plug-ins with a switch of their own: harness_bridge turns on with 「AI 对话」. */
const switchable = (id: PluginId) => id !== 'harness_bridge';

/** Items in display order: pages (and, with a query, the places inside them), then search hits (only with a query), then actions;
 *  `off` says which desktop ops this shell lacks, `keys` the saved hotkeys, `plugins` which pages and actions are 已关闭, `saved`
 *  the switches config.json holds (what 开启 / 关闭 flips; null while unread), `pi` whether the kernel is Pi (which needs light_ai alone;
 *  null while the kernel is unread), `quietOn` whether quiet time runs, `manual` the manual's texts once loaded. */
export function paletteItems(
  query: string,
  routes: PageRoute[],
  index: PaletteIndex | undefined,
  off: Partial<Record<DesktopOp, string>>,
  keys: HotkeyLabels,
  plugins: PluginState,
  { dev, saved, pi, quietOn }: { dev: boolean; saved: PluginState | null; pi: boolean | null; quietOn: boolean },
  pluginActions: readonly PluginAction[],
  manual?: typeof import('../features/codex/data'),
): PaletteItem[] {
  const q = query.trim().toLowerCase();
  const has = (text: string) => !q || text.toLowerCase().includes(q);
  const t = i18next.t;
  const pageGroup = t('shell:palette.groups.pages');
  const actionGroup = t('shell:palette.groups.actions');
  const shown = (page: string) => routes.some((r) => r.id === page && r.nav !== false);
  // Without a query only 舞蹈 of the places is listed, after 角色.
  const inside = places()
    .filter((p) => (!p.dev || dev) && shown(p.to.page))
    .filter((p) => (q ? has(`${p.title} ${pageTitle({ id: p.to.page, title: p.to.page })} ${p.id} ${p.id === 'mmd' ? t('shell:palette.mmdWords') : ''}`) : p.id === 'mmd'))
    .map((p): PaletteItem => ({
      key: `place-${p.id}`,
      group: pageGroup,
      label: p.title,
      icon: p.icon,
      ...blocked(p.block?.(plugins), () => ({ hint: pageTitle({ id: p.to.page, title: p.to.page }), run: { kind: 'nav' as const, target: p.to } })),
    }));
  const pageHint = (r: PageRoute) => {
    const b = routeBlock(r, plugins);
    return !b ? '' : b.prerequisite ? t('settings:feature.state.missing_prerequisite') : t('common:status.off');
  };
  const pages: PaletteItem[] = routes
    .filter((r) => r.nav !== false)
    .flatMap((r): PaletteItem[] => [
      ...(has(`${pageTitle(r)} ${r.en} ${r.id}`)
        ? [{ key: `page-${r.id}`, group: pageGroup, label: pageTitle(r), ...(r.icon ? { icon: r.icon } : {}), hint: pageHint(r), shortcut: r.hotkey, run: { kind: 'nav' as const, target: { page: r.id as PageId } } }]
        : []),
      ...(r.id === 'character' ? inside.filter((p) => p.key === 'place-mmd') : []),
    ]);
  pages.push(...inside.filter((p) => p.key !== 'place-mmd'));
  const name = (id: PluginId) => t(`plugins:${id}`);
  // A switch's words are its direction's: 「关闭」 finds no 开启 row.
  const flip = (id: PluginId) => {
    const words = `${id} ${t('shell:palette.plugin.words')}`;
    if (!saved) return { label: name(id), words, ...closed(t('settings:bandRow.unread')) };
    if (saved[id]) return { label: t('shell:palette.plugin.off', { name: name(id) }), words: `${words} ${t('shell:palette.plugin.wordsOff')}`, hint: t('common:nav.features'), run: { kind: 'plugin' as const, id, on: false, with: [] } };
    const withIds = unmetRequires(id, saved).map((r) => r.split('|')[0] as PluginId);
    const on = { label: t('shell:palette.plugin.on', { name: name(id) }), words: `${words} ${t('shell:palette.plugin.wordsOn')}` };
    // 「AI 对话」 saves harness_bridge with it unless the kernel is Pi, so it waits for the kernel as its card on 功能 does.
    if (pi === null && [id, ...withIds].includes('light_ai')) return { ...on, ...closed(t('settings:bandRow.unread')) };
    const hint = withIds.length ? t('settings:featureBoard.turnOnWith', { names: withIds.map(name).join(t('settings:listSep')) }) : t('common:nav.features');
    return { ...on, hint, run: { kind: 'plugin' as const, id, on: true, with: withIds } };
  };
  // Each plug-in's place and switch, found by a query: its place greyed while it is off; its switch works either way.
  const features = q
    ? PLUGINS.flatMap((p): Array<PaletteItem & { words: string }> => {
        const to = PLUGIN_OPEN[p.id];
        return [
          ...(to ? [{ key: `open-${p.id}`, group: actionGroup, label: t('shell:palette.plugin.open', { name: name(p.id) }), words: `${p.id} ${t('common:actions.open')}`, ...blocked(pluginBlock(p.id, plugins), () => ({ hint: pageTitle({ id: to.page, title: to.page }), run: { kind: 'nav' as const, target: to } })) }] : []),
          ...(switchable(p.id)
            ? [{ key: `flip-${p.id}`, group: actionGroup, ...flip(p.id) }]
            : []),
        ];
      })
    : [];
  // The kernel recheck needs the kernel's plug-ins.
  const engineOff = kernelOff(pi !== false, (id) => plugins[id]);
  const actions: PaletteItem[] = [
    { key: 'quick-input', group: actionGroup, label: t('shell:palette.quickInput.label'), shortcut: keys.hk_quick, words: t('shell:palette.quickInput.words'), ...desktop('quickInput', t('shell:palette.quickInput.hint'), off) },
    { key: 'look', group: actionGroup, label: t('plugins:screen_reading'), shortcut: keys.hk_look, words: t('shell:palette.look.words'), ...blocked(pluginBlock('screen_reading', plugins), () => desktop('look', t('shell:palette.look.hint'), off)) },
    { key: 'quiet', group: actionGroup, words: t('shell:palette.quiet.words'), ...(quietOn
      ? { label: t('surfaces:ring.quietEnd'), hint: t('surfaces:ring.quietEndDesc'), run: { kind: 'quietEnd' as const } }
      : { label: t('shell:palette.quiet.label'), hint: t('shell:palette.quiet.hint'), run: { kind: 'quiet' as const } }) },
    { key: 'recheck', group: actionGroup, label: t('shell:palette.recheck.label'), words: t('shell:palette.recheck.words'), ...(engineOff ? closed(offReason(engineOff)) : { hint: settingPath('kernel'), run: { kind: 'recheck' as const } }) },
    { key: 'assign', group: actionGroup, label: t('common:actions.assignTask'), shortcut: '⌘N', words: t('shell:palette.assign.words'), ...blocked(pluginBlock('personal_agent', plugins), () => ({ hint: t('common:nav.tasks'), run: { kind: 'nav' as const, target: { page: 'tasks', create: 'role', focus: 'task-create' } as NavTarget } })) },
    { key: 'codex-open', group: actionGroup, label: t('features:help.title'), hint: t('features:help.tabs.manual'), icon: 'help' as const, words: t('shell:palette.codex.words'), run: { kind: 'codex' as const } },
    // Its row in 设置 › 关于 asks first: setup clears which page tours were seen.
    { key: 'onboarding', group: actionGroup, label: t('settings:rows.onb'), words: t('settings:keywords.onb'), hint: settingPath('about'), run: { kind: 'nav' as const, target: ONBOARDING_ROW } },
    ...(index?.tasks ?? []).filter(stoppable).map((task) => ({
      key: `stop-${task.id}`,
      group: actionGroup,
      label: t('shell:palette.stopTask.label', { title: task.title }),
      hint: t('shell:palette.stopTask.hint'),
      words: t('shell:palette.stopTask.words'),
      run: { kind: 'stop' as const, task },
    })),
    // After the task stops, so 「停止」 still lands on a task first.
    { key: 'stop-speech', group: actionGroup, label: t('shell:palette.stopSpeech.label'), words: t('shell:palette.stopSpeech.words'), ...blocked(pluginBlock('voice', plugins), () => desktop('stopSpeech', t('shell:palette.stopSpeech.hint'), off)) },
    ...features,
  ]
    .filter((a) => has(`${a.label} ${a.words}`))
    .map(({ words: _words, ...a }) => a);
  // The user plug-ins' actions, the same list as 快速输入's 「/」: a query that starts with an action's name hands it the words after the
  // name; those whose name or plug-in holds the query are listed with nothing typed. One whose plug-in cannot run, or that needs a line
  // or a selection ⌘K does not have, is greyed with why.
  const named = pluginActions.filter((a) => q === a.label.toLowerCase() || q.startsWith(`${a.label.toLowerCase()} `));
  const pluginGroup = t('userPlugins:group');
  // The action the query names exactly, then those whose name holds the whole query (「Translate document」 for 「translate doc」), then
  // the shorter ones the query starts with.
  const exact = (a: PluginAction) => q === a.label.toLowerCase();
  const plugin: PaletteItem[] = [
    ...named.filter(exact).map((a) => ({ a, typed: '' })),
    ...pluginActions.filter((a) => !named.includes(a) && has(`${a.label} ${a.pluginName}`)).map((a) => ({ a, typed: '' })),
    ...named.filter((a) => !exact(a)).map((a) => ({ a, typed: query.trim().slice(a.label.length).trim() })),
  ]
    .map(({ a, typed }) => ({
      key: a.key, group: pluginGroup, label: a.label, pluginIcon: a.icon,
      ...(a.off
        ? closed(a.off)
        : a.inputs.includes('selection')
          ? closed(t('userPlugins:quick.needSelection', { name: a.label }))
          : a.inputs.includes('typed') && !typed
            ? closed(t('userPlugins:quick.needTyped', { name: a.label }))
            : { hint: a.hint, run: { kind: 'pluginAction' as const, plugin: a.plugin, action: a.action, name: a.label, inputs: a.inputs, text: typed } }),
    }));
  // Each user plug-in's details on the features canvas, after its actions.
  const detailGroup = t('common:nav.features');
  const detail: PaletteItem[] = [...new Map(pluginActions.map((a) => [a.plugin, a])).values()]
    .filter((a) => has(a.pluginName))
    .map((a) => ({
      key: `plugin-detail-${a.plugin}`, group: detailGroup, label: t('userPlugins:palette.detail', { name: a.pluginName }), pluginIcon: a.icon,
      hint: t('userPlugins:palette.detailHint'), run: { kind: 'nav' as const, target: { page: 'features', item: a.plugin } as NavTarget },
    }));
  if (!q) return [...pages, ...actions, ...plugin, ...detail];
  const found: Omit<PaletteItem, 'group'>[] = index
    ? [
        ...index.tasks
          .filter((t) => has(t.title))
          .slice(0, MAX_HITS)
          .map((task) => ({ key: `task-${task.id}`, label: task.title, icon: 'mission' as const, hint: t('shell:palette.hit.state', { kind: t('common:nav.tasks'), state: taskState(task) }), run: { kind: 'nav' as const, target: { page: 'tasks', sel: task.id } as NavTarget } })),
        ...index.conversations
          .filter((c) => has(c.title))
          .slice(0, MAX_HITS)
          .map((c) => ({ key: `conv-${c.id}`, label: c.title, icon: 'sns_icon' as const, hint: t('shell:palette.hit.chat', { kind: t('common:nav.chat'), count: c.turn_count }), run: { kind: 'nav' as const, target: { page: 'chat', conv: c.id } as NavTarget } })),
        ...index.facts
          .filter((f) => has(f.text))
          .slice(0, MAX_HITS)
          .map((f) => ({
            key: `fact-${f.id}`,
            label: f.text,
            icon: 'narrate' as const,
            hint: f.state === 'candidate' ? t('shell:palette.hit.state', { kind: t('common:nav.memory'), state: t('memory:votes.title') }) : t('common:nav.memory'),
            run: { kind: 'nav' as const, target: { page: 'memory', view: 'about', sel: f.id } as NavTarget },
          })),
        ...index.deliveries
          .flatMap((d) => d.artifacts.filter((a) => has(a.name)).map((a) => ({ d, a })))
          .slice(0, MAX_HITS)
          .map(({ d, a }) => ({ key: `file-${d.id}-${a.artifact_id}`, label: a.name, icon: 'narrate' as const, hint: t('shell:palette.hit.file'), run: { kind: 'nav' as const, target: { page: 'tasks', sel: d.task_id } as NavTarget } })),
      ]
    : [];
  const hits = found.map((h) => ({ ...h, group: t('shell:palette.found', { count: found.length }) }));
  // What the query itself can become: her answer in the current topic, or a task she does in the background.
  const directGroup = t('shell:palette.groups.direct');
  const direct: PaletteItem[] = [
    { key: 'ask', group: directGroup, label: t('shell:palette.ask.label', { text: query.trim() }), icon: 'sns_emojichangeicon', shortcut: '⌘↩', ...blocked(pluginBlock('light_ai', plugins), () => ({ hint: t('shell:palette.ask.hint'), run: { kind: 'ask' as const, text: query.trim() } })) },
    { key: 'dispatch', group: directGroup, label: t('shell:palette.dispatch.label', { text: query.trim() }), icon: 'mission', ...blocked(pluginBlock('personal_agent', plugins), () => ({ hint: t('shell:palette.dispatch.hint'), run: { kind: 'dispatch' as const, text: query.trim() } })) },
  ];
  const codexHits: PaletteItem[] = manual && q
    ? [
        ...manual.searchGuides(q).slice(0, 2).map((g) => ({
          key: `codex-guide-${g.id}`,
          group: t('features:help.tabs.manual'),
          label: g.title,
          icon: 'help' as const,
          hint: g.subtitle,
          run: { kind: 'codex' as const, detail: { guideId: g.id } },
        })),
        ...manual.searchEntries(q).slice(0, 4).map((e) => ({
          key: `codex-entry-${e.id}`,
          group: t('features:help.tabs.manual'),
          label: e.title,
          icon: 'help' as const,
          hint: manual.CODEX_GROUPS.filter((g) => g.id === e.group).map(manual.groupLabel).join(''),
          run: { kind: 'codex' as const, detail: { entryId: e.id } },
        })),
      ]
    : [];
  const queried = [...codexHits, ...direct];
  // Enter runs the first row: an action the query names in full comes before the manual.
  return [...pages, ...hits, ...actions, ...(named.some(exact) ? [...plugin, ...queried] : [...queried, ...plugin]), ...detail];
}

/** A task's state as the tasks page's board names it. */
function taskState(task: Task): string {
  const t = i18next.t;
  const eff = effectiveState(task);
  if (task.status === 'needs_review') return t('tasks:board.wait.review');
  if (eff === 'waiting') return t('tasks:rows.groups.wait');
  if (eff === 'failed') return t('tasks:steps.failed');
  if (eff === 'done') return t('common:status.completed');
  if (eff === 'stopped') return t('common:status.stopped');
  if (eff === 'idle') return t('common:status.idle');
  return t('common:status.inProgress');
}
