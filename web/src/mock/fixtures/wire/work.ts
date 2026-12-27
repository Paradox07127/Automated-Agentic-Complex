// Work as agentd sends it: `/work`, approvals, interactions, sessions.
import type { WireApproval, WireInteraction, WireSession, WireWork } from '../../../domain/wire';
import { atS, DAY, NOW } from '../clock';
import * as id from '../ids';

const YESTERDAY_S = DAY / 1000;

const file = (path: string, version = 1, opened = false) => ({ run_id: 'run-wrote', path, absolute_path: path.replace(/^~\//, '/Users/me/'), version, opened });

export const work = (w: Pick<WireWork, 'id' | 'title' | 'state' | 'created_at'> & Partial<WireWork>): WireWork => ({
  reason: null,
  engine: null,
  folder: null,
  session_id: null,
  conversation_id: null,
  run_id: null,
  started_at: null,
  ended_at: null,
  summary: '',
  files: [],
  withdrawn: false,
  files_missing: false,
  ...w,
});

/** `GET /work`: the open ones first, the newest first; then the ended, the last ended first. */
export const WIRE_WORK: WireWork[] = [
  work({ id: id.T8, title: '给 agentd 的 /feed line 加 lane 字段', engine: 'claude', folder: '~/demo-app/agent', state: 'running', created_at: atS(14, 32, 10) }),
  work({ id: id.T3, title: '汇总 10 月开销表', state: 'running', run_id: 'run-9c1e', created_at: atS(14, 26), started_at: atS(14, 26) }),
  work({ id: id.T2, title: '修 HostLink 断线重连', engine: 'codex', folder: '~/demo-app/app', session_id: id.S_C07A, state: 'waiting', created_at: atS(14, 20), started_at: atS(14, 20) }),
  work({
    id: id.T1,
    title: '整理本周提交周报',
    state: 'waiting',
    run_id: 'run-8d03',
    conversation_id: id.C1,
    created_at: atS(14, 14),
    started_at: atS(14, 22, 5),
    files: [file('~/Documents/周报/2026-W44 周报.md', 2), file('~/Documents/周报/提交统计.csv', 1, true)],
  }),
  work({
    id: id.T4,
    title: '生成 Metal 渲染基准报告',
    state: 'done',
    run_id: 'run-5b20',
    created_at: atS(10, 40),
    started_at: atS(10, 40),
    ended_at: atS(10, 58),
    summary: 'Metal 渲染基准：60 fps 下 p95 15.6 ms，GPU 6.1 ms。',
    files: [file('~/Documents/报告/metal-bench-1029.md')],
  }),
  work({
    id: id.T9,
    title: '把各版本的渲染性能数据整理成给评审会用的对比表，再写一页结论',
    state: 'done',
    run_id: 'run-3e77',
    created_at: atS(10, 20),
    started_at: atS(10, 20),
    ended_at: atS(10, 36),
    summary: '（没有找到你点名要的文件：对比表.xlsx。也可能写在了别的地方。）\n\n结论写好了，60 fps 下新版的 p95 低 1.8 ms。',
    files: [file('~/Documents/报告/结论.md')],
    files_missing: true,
  }),
  work({ id: id.T6, title: '下载资源索引', state: 'failed', run_id: 'run-0f11', created_at: atS(10, 12), started_at: atS(10, 12), ended_at: atS(10, 15) }),
  work({ id: id.T7, title: '清理旧截图缓存', engine: 'claude', folder: '~/Library/Caches', state: 'stopped', reason: 'restart', created_at: atS(22, 31) - YESTERDAY_S, ended_at: atS(22, 40) - YESTERDAY_S }),
];

// ---- pending ----

const approval = (a: Partial<WireApproval> & Pick<WireApproval, 'request_id' | 'generation' | 'source' | 'session_id' | 'tool_name' | 'tool_summary' | 'seconds_left'>): WireApproval => ({
  title: null,
  work: null,
  display_session: null,
  agent_id: null,
  kind: 'tool',
  dispatch: null,
  summary_truncated: false,
  summary_length: a.tool_summary?.length ?? null,
  content_preview: null,
  content_preview_truncated: false,
  content_preview_length: 0,
  cwd: null,
  dangerous: false,
  danger_rule: null,
  trace_id: null,
  options: ['allow', 'allow_session', 'deny'],
  session_scope: { kind: 'tool', detail: a.tool_name ?? '' },
  status: 'pending',
  created_at: NOW / 1000 - (a.seconds_left == null ? 60 : 55 - a.seconds_left),
  ...a,
});

/** `GET /approvals` read at NOW. Order is deliberately mixed; `sortPending` orders it. */
export const WIRE_APPROVALS: WireApproval[] = [
  approval({
    request_id: id.A2,
    generation: 7,
    display_session: id.S_C07A,
    source: 'codex',
    session_id: id.S_C07A,
    tool_name: 'Edit',
    tool_summary: 'Sources/CompanionCore/HostLink.swift',
    content_preview:
      '@@ -212,7 +212,7 @@ func reconnect() {\n-    let timeout: TimeInterval = 1.5\n+    let timeout: TimeInterval = 3.0\n     let backoff = Backoff(max: 30)',
    content_preview_length: 120,
    cwd: '~/demo-app/app',
    trace_id: 'tr7',
    seconds_left: 23,
  }),
  approval({
    request_id: id.A3,
    generation: 8,
    display_session: id.S_C07A,
    source: 'codex',
    session_id: id.S_C07A,
    tool_name: 'Bash',
    tool_summary: 'swift test --filter HostLinkTests',
    cwd: '~/demo-app/app',
    seconds_left: 34,
  }),
  approval({
    request_id: id.A1,
    generation: 9,
    display_session: id.S_5E10,
    source: 'claude',
    session_id: id.S_5E10.slice('claude:'.length),
    tool_name: 'Bash',
    tool_summary: 'rm -rf build/ .build/release && swift build -c release',
    summary_truncated: true,
    summary_length: 212,
    cwd: '~/demo-app/app',
    dangerous: true,
    danger_rule: 'rm_recursive',
    options: ['allow', 'deny'],
    session_scope: null,
    seconds_left: 41,
  }),
];

/** `GET /agent/interactions` requests. */
export const WIRE_INTERACTIONS: WireInteraction[] = [
  {
    request_id: id.Q1,
    state: 'pending',
    revision: 1,
    answer: null,
    expires_at: 0,
    run_id: 'run-8d03',
    kind: 'question',
    conversation_id: id.C1,
    generation: 1,
    created_at: atS(14, 27, 40),
    data: {
      questions: [{ id: 'scope', question: '周报里要不要包含外部会话的提交？', options: [{ label: '包含' }, { label: '不包含' }, { label: '单列一节', description: '放在最后' }] }],
      character_id: id.CHARACTER,
      scope_id: null,
      user_text: '帮我整理这周的提交，出一份周报',
      job_id: id.T1,
    },
  },
];

// ---- sessions ----

/** `GET /sessions`: external rows (registry) then own rows (own.py to_dict). */
export const WIRE_SESSIONS: WireSession[] = [
  { session_id: id.S_5E10, own: false, target: 'claude', cwd: '~/demo-app', title: null, state: 'awaiting_approval', last_line: null, started_at: null, updated_at: atS(14, 32, 6), observed_at: atS(14, 32, 6), origin: {} },
  { session_id: id.S_9A41, own: false, target: 'codex', cwd: '~/demo-app/pipeline', title: null, state: 'running_tool', last_line: null, started_at: null, updated_at: atS(13, 32), observed_at: atS(14, 32), origin: {} },
  { session_id: id.S_D0C2, own: false, target: 'claude', cwd: '~/demo-app/docs', title: null, state: 'idle', last_line: null, started_at: null, updated_at: atS(14, 25), observed_at: atS(14, 31), origin: {} },
  {
    session_id: id.S_C07A,
    own: true,
    target: 'codex',
    cwd: '~/demo-app/app',
    title: '修 HostLink 断线重连',
    state: 'awaiting_approval',
    last_line: '待批准：Edit Sources/CompanionCore/HostLink.swift',
    started_at: atS(14, 20),
    updated_at: atS(14, 31, 38),
    origin: null,
    task_id: id.T2,
    mode: 'workspace_write',
    pinned: false,
    archived: false,
    revision: 1,
  },
];
