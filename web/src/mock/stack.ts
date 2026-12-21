// Desktop stack mocks. The fake bridge pushes the shell's own cards on `stack.onCards` and answers agentd's `GET /stack`
// with the rest, as the shell and agentd do in the app. Cards derive from PENDING.
import {
  APPROVALS,
  DELIVERIES,
  NOW,
  PENDING,
  pick,
  SECOND,
  TASKS,
  at,
  SESSIONS,
  WIRE_INTERACTION_APPROVAL,
  WIRE_INTERACTION_APPROVAL_DANGER,
  WIRE_INTERACTION_APPROVAL_AGENTD,
} from './fixtures';
import type { DesktopPresenceResponse, StackResponse } from '../bridge/agentd-routes.generated';
import type { BridgeError, DesktopStackCard, StackPayload } from '../bridge/protocol';
import { hashQuery } from '../ui/pageQuery';
import type { MockRoute } from './types';
import { fromInteraction, type StackCard, type StackHistoryEntry } from '../domain';
import { presetFor } from '../surfaces/stack/demos';
import { A1, A2, A3, DLV_T4_V1, Q1, S_5E10, S_9A41, S_C07A, S_D0C2, T2, T3, T6 } from './fixtures/ids';

const t6 = pick(TASKS, T6);
const sessionTask = (sessionId: string | null) => SESSIONS.find((s) => s.own && s.id === sessionId)?.task_id ?? null;

function pendingCards(): StackCard[] {
  return PENDING.map((p): StackCard => {
    if (p.kind === 'approval') {
      const ext = p.task_id ? pick(TASKS, p.task_id).source === 'ext' : SESSIONS.find((s) => s.display_session === p.display_session)?.kind === 'ext';
      return { id: p.id, kind: 'approval', at: p.since, item: p, session: ext ? 'terminal' : 'task', task_id: sessionTask(p.session_id) };
    }
    if (p.kind === 'question') return { id: p.id, kind: 'question', at: p.since, item: p };
    return {
      id: p.id,
      kind: 'review',
      source: 'delivery',
      at: p.since,
      item: p,
      delivery: pick(DELIVERIES, p.delivery_id),
      summary: '按项目分组：Companion 58、agentd 41、渲染管线 29、其他 14。',
      lifeS: 36,
      lifeTotalS: 60,
    };
  });
}

const delivery: StackCard = {
  id: 'n-dlv-t4',
  kind: 'delivery',
  at: at(14, 31, 50),
  delivery: pick(DELIVERIES, DLV_T4_V1),
  title: 'Metal 渲染基准报告已完成',
  summary: '60 fps 下 P95 帧时间 17.9 ms，比上周降 2.1 ms。阴影精度「高」时 GPU 每帧 11.8 ms，建议默认用「中」。',
  lifeS: 20,
  lifeTotalS: 20,
};
const error: StackCard = { id: 'n-err-t6', kind: 'error', at: at(14, 31), task_id: T6, title: t6.title, reason: t6.failure?.reason ?? '' };
const reminder: StackCard = { id: 'n-rem', kind: 'notice', variant: 'reminder', at: at(14, 30), title: '周会', commitment_id: 'c0f6a7b8c9d0' };
const look: StackCard = { id: 'n-look', kind: 'notice', variant: 'look', at: at(14, 32), title: '看到了：Terminal — demo-app' };

const roleApproval: StackCard = { id: WIRE_INTERACTION_APPROVAL.request_id, kind: 'question', at: at(14, 31), item: fromInteraction(WIRE_INTERACTION_APPROVAL, NOW) };
const roleDanger: StackCard = { id: WIRE_INTERACTION_APPROVAL_DANGER.request_id, kind: 'question', at: at(14, 32), item: fromInteraction(WIRE_INTERACTION_APPROVAL_DANGER, NOW) };
const roleAgentd: StackCard = { id: WIRE_INTERACTION_APPROVAL_AGENTD.request_id, kind: 'question', at: at(14, 33), item: fromInteraction(WIRE_INTERACTION_APPROVAL_AGENTD, NOW) };
const t2 = pick(TASKS, T2);
const codingReview: StackCard = {
  id: `review-${T2}`,
  kind: 'review',
  source: 'coding',
  at: at(14, 31, 45),
  item: { id: `review-${T2}`, kind: 'review', task_id: T2, title: t2.title, source: `Codex │ ${t2.title}`, since: at(14, 31, 45), cwd: t2.cwd ?? null, verification_source: 'unverified' },
  summary: '断线后 2 秒内自动重连，补了 3 个单元测试；还没在真机上跑过。',
};

// Feed announces (done / brief) and the note native adds after a role-approval answer saved with resume_required.
const done: StackCard = {
  id: 'n-done',
  kind: 'notice',
  variant: 'done',
  at: at(14, 32, 10),
  title: '本周提交周报已整理好',
  body: '142 条提交按项目分组，放在 ~/Documents/周报/10-30.md。',
};
const brief: StackCard = { id: 'n-brief', kind: 'notice', variant: 'brief', at: at(14, 32, 20), title: '周报进度', body: '已读完 3 个仓库的提交，正在按项目分组。' };
const resume: StackCard = { id: `resume-${WIRE_INTERACTION_APPROVAL.request_id}`, kind: 'notice', variant: 'resume', at: at(14, 32, 30), title: '回答已保存 · 在主窗口继续', task_id: T3 };

// Notices native raises itself (StackSource setComputerUse / setVoiceHint / setAvatarLoading).
const computer: DesktopStackCard = {
  id: 'computer-use',
  kind: 'notice',
  variant: 'computer',
  at: at(14, 31, 55),
  title: '正在操作',
  phase: 'executing',
  target_app: '访达',
  target_title: '下载',
  action: '整理下载文件夹：已移动 12 / 30 个文件',
  scopes: ['下载文件夹', '只移动不删除'],
};
const loadingFailed: DesktopStackCard = { id: 'avatar-loading', kind: 'notice', variant: 'loading', at: at(14, 31, 20), title: '加载资源失败：缺少待机动作', phase: 'failed' };
const recovering: DesktopStackCard = {
  id: 'avatar-loading',
  kind: 'notice',
  variant: 'loading',
  at: at(14, 32),
  title: '角色恢复中',
  phase: 'recovering',
  character: '佩丽卡',
  retry_at: NOW + 5 * SECOND,
};
const micDenied: DesktopStackCard = {
  id: 'voice-hint',
  kind: 'notice',
  variant: 'voice',
  at: at(14, 31, 10),
  title: '麦克风被拒',
  phase: 'mic_denied',
  text: 'Agentic Complex 没有麦克风权限，按住说话用不了',
};
const downloading: DesktopStackCard = {
  id: 'voice-hint',
  kind: 'notice',
  variant: 'voice',
  at: at(14, 32, 5),
  title: '第一次用，要先下载识别模型',
  phase: 'downloading',
  fraction: 0.42,
  received_mb: 63,
  total_mb: 150,
};

/** Native-card scenarios, the dangerous role approval and agentd's own;STACK_PRESETS has none for them, so `demo=` names them directly. */
const NATIVE_SCENARIOS = new Set(['desktop', 'desktop-progress', 'desktop-recovering', 'role-approval-danger', 'role-approval-agentd']);

/** What native pushes on the card channel while agentd is not running. */
const OFFLINE: BridgeError = { code: 'offline', detail: '后台服务未运行' };

const history: StackHistoryEntry[] = [
  { id: 'h-review-v1', at: at(14, 22), title: '整理本周提交周报 v1 · 已退回', card: { ...pendingCards().find((c) => c.kind === 'review')!, id: 'h-r1' } },
  { id: 'h-look', at: at(13, 5), title: '看到了：Xcode — HostLink.swift', card: { ...look, id: 'h-look-card', title: '看到了：Xcode — HostLink.swift' } },
  { id: 'h-dlv', at: at(11, 2), title: 'Metal 渲染基准报告 · 已接受', card: { ...delivery, id: 'h-dlv-card' } },
  { id: 'h-err', at: at(10, 15), title: '下载资源索引出错', card: { ...error, id: 'h-err-card' } },
];

/** Cards per demo scenario; every scenario reads the shared fixtures. */
export function stackScenario(name: string): StackPayload {
  const pending = pendingCards();
  // q1, the review and a3 were set aside earlier (稍后), so they wait in the queue bar.
  const fold = (c: StackCard): StackCard => (c.kind === 'question' || c.kind === 'review' || c.id === A3 ? { ...c, collapsed: true } : c);
  const base = { now: NOW, history: [] as StackHistoryEntry[] };
  switch (name) {
    case 'question':
      return { ...base, cards: pending.filter((c) => c.kind === 'question') };
    case 'role-approval':
      return { ...base, cards: [roleApproval, ...pending.filter((c) => c.kind === 'question').slice(0, 1)] };
    case 'role-approval-danger':
      return { ...base, cards: [roleDanger] };
    case 'role-approval-agentd':
      return { ...base, cards: [roleAgentd] };
    case 'notices':
      return { ...base, cards: [resume, done, brief] };
    case 'coding-review':
      return { ...base, cards: [codingReview, ...pending.filter((c) => c.kind === 'review')] };
    case 'review':
      return { ...base, cards: [...pending.filter((c) => c.kind === 'review'), delivery] };
    case 'delivery':
      return { ...base, cards: [delivery, reminder] };
    case 'task-error':
      return { ...base, cards: [error, look] };
    case 'timeout': {
      const a3 = pick(APPROVALS, A3);
      const a2 = pick(APPROVALS, A2);
      return {
        ...base,
        cards: [
          { id: A3, kind: 'approval', at: a3.since, item: { ...a3, seconds_left: 0 }, session: 'task', task_id: sessionTask(a3.session_id) },
          { id: A2, kind: 'approval', at: a2.since, item: a2, session: 'task', task_id: sessionTask(a2.session_id), outcome: { kind: 'elsewhere', at: NOW - 20 * SECOND } },
        ],
      };
    }
    case 'history':
      return { ...base, cards: [reminder], history };
    // A2 waits on its own coding session, which presence lists (`stackSessions`).
    case 'session-approval':
      return { ...base, cards: pending.filter((c) => c.id === A2) };
    // Q1 on the session that asked it, and the dangerous A1 on its Claude session.
    case 'session-question':
      return { ...base, cards: pending.filter((c) => c.id === Q1) };
    case 'session-danger':
      return { ...base, cards: pending.filter((c) => c.id === A1) };
    // The prototype shot (shots/desktop.png): one plain approval above a delivery.
    case 'proto':
      return { ...base, cards: [...pending.filter((c) => c.id === A2), delivery] };
    case 'collapsed':
      return { ...base, cards: pending.map((c) => ({ ...c, collapsed: true })), history };
    case 'empty':
      return { ...base, cards: [] };
    // 电脑操作 (P0) ahead of a plain approval, then 麦克风被拒.
    case 'desktop':
      return { ...base, cards: [...pending.filter((c) => c.id === A2), micDenied, computer] };
    case 'desktop-progress':
      return { ...base, cards: [loadingFailed, downloading, look] };
    case 'desktop-recovering':
      return { ...base, cards: [recovering] };
    default:
      return { ...base, cards: [...pending.map(fold), delivery], history };
  }
}

/** The notices the shell raises itself; every other card is agentd's. */
const NATIVE_VARIANTS = new Set(['computer', 'voice', 'loading', 'drop', 'look']);
const isNative = (c: StackPayload['cards'][number]) => c.kind === 'notice' && NATIVE_VARIANTS.has(c.variant);

const scenarioOf = (query: URLSearchParams) => {
  const demo = query.get('demo');
  return demo && NATIVE_SCENARIOS.has(demo) ? demo : presetFor(demo).scenario;
};

/** What the fake bridge pushes on `stack.onCards` for a `demo=` query: the shell's own cards. */
export function stackPush(query: URLSearchParams): StackPayload | { error: BridgeError } {
  const scenario = scenarioOf(query);
  if (scenario === 'offline') return { error: OFFLINE };
  const p = stackScenario(scenario);
  return { ...p, cards: p.cards.filter(isNative), history: p.history.filter((h) => isNative(h.card)) };
}

/** agentd's `GET /stack` for a `demo=` query: the scenario's other cards, each shown as a plain card; none without a demo,
 *  so a page under test shows only the cards it is given. */
function agentdStack(query: URLSearchParams): StackResponse {
  const scenario = query.get('demo') ? scenarioOf(query) : 'empty';
  const p = scenario === 'offline' ? { now: NOW, cards: [], history: [] } : stackScenario(scenario);
  const cards = p.cards.filter((c) => !isNative(c));
  const waits = (c: (typeof cards)[number]) => (c.kind === 'approval' || c.kind === 'question' || c.kind === 'review') && !('outcome' in c && c.outcome) && !c.receipt;
  return {
    cards: cards.map((c) => ({ ...c, presentation: { mode: 'card', system_note: false } })),
    history: p.history.filter((h) => !isNative(h.card)),
    pending_count: cards.filter(waits).length,
    notes: [],
    now: p.now,
  } as StackResponse;
}

export const routes: MockRoute[] = [
  { method: 'GET', path: '/stack', handler: () => ({ status: 200, body: agentdStack(hashQuery()) }) },
  { method: 'POST', path: '/stack/cards/:card_id/collapse', handler: () => ({ status: 200, body: { ok: true } }) },
];

/** The fields of a presence `sessions[]` row the fake bridge does not fill in itself. */
type SessionRow = Omit<DesktopPresenceResponse['sessions'][number], 'started_at' | 'own_app'>;

/** A presence `sessions[]` row (desktop_presence.py `snapshot`, epoch seconds) with the words agentd sends; `between` is a running one between tools. */
function sessionRow(id: string, backend: string, title: string, status: string, [activity, doing]: [string, string], agoS: number, tool: string | null, target: string | null, approvals: string[] = [], between = false): SessionRow {
  const state = between ? 'thinking' : ({ needs_you: 'awaiting_approval', error: 'error', done: 'done', running: 'running_tool' }[status] ?? 'running');
  return { id, backend, title, state, updated_at: (NOW - agoS * SECOND) / 1000, tool, target, approvals, status, activity, doing };
}

/** The session rows a stack demo names (`sessions` in its preset), in presence's order; null keeps the shared fixtures. */
export function stackSessions(query: URLSearchParams): { sessions: SessionRow[]; additional_sessions: number } | null {
  switch (presetFor(query.get('demo')).sessions) {
    case 'one':
      return { sessions: [sessionRow(S_9A41, 'codex', '整理渲染管线的构建脚本', 'running', ['工具执行中', '跑一遍 host 单元测试'], 40, 'Bash', '跑一遍 host 单元测试')], additional_sessions: 0 };
    case 'between':
      return { sessions: [sessionRow(S_9A41, 'codex', '整理渲染管线的构建脚本', 'running', ['思考中', '思考中'], 12, 'Bash', '跑一遍 host 单元测试', [], true)], additional_sessions: 0 };
    case 'three':
      return {
        sessions: [
          sessionRow(S_5E10, 'claude', 'HostLink 断线后不重连', 'error', ['出错', '出错'], 90, 'Bash', '跑一遍 host 单元测试'),
          sessionRow(S_D0C2, 'claude', '补桌面叠卡的设计说明', 'done', ['已完成', '已完成'], 5, 'Write', 'DESIGN.md'),
          sessionRow(S_9A41, 'codex', '整理渲染管线的构建脚本', 'running', ['工具执行中', '跑一遍 host 单元测试'], 40, 'Bash', '跑一遍 host 单元测试'),
        ],
        additional_sessions: 2,
      };
    case 'approval':
      return {
        sessions: [
          sessionRow(S_C07A, 'codex', '修 HostLink 断线重连', 'needs_you', ['待批准', '待批准 HostLink.swift'], 24, 'Edit', 'HostLink.swift', [A2]),
          sessionRow(S_9A41, 'codex', '整理渲染管线的构建脚本', 'running', ['工具执行中', '跑一遍 host 单元测试'], 40, 'Bash', '跑一遍 host 单元测试'),
        ],
        additional_sessions: 0,
      };
    case 'question':
      return { sessions: [sessionRow(S_D0C2, 'claude', '整理这周的提交，出一份周报', 'needs_you', ['待批准', '待批准'], 240, null, null, [Q1])], additional_sessions: 0 };
    case 'danger':
      return { sessions: [sessionRow(S_5E10, 'claude', 'HostLink 断线后不重连', 'needs_you', ['待批准', '待批准 rm'], 4, 'Bash', 'rm', [A1])], additional_sessions: 0 };
    default:
      return null;
  }
}
