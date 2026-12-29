// The user's own coding sessions (agentd `/coding-sessions`): one in every state, two of one name. `demo=sessions-off` and
// `demo=sessions-paused` in the page URL: reading them is not allowed, or paused.
import type { CodingSessionResponse, CodingSessionsResponse } from '../bridge/agentd-routes.generated';
import { hashQuery } from '../ui/pageQuery';
import { atS } from './fixtures';
import { S_5E10, S_9A41, S_ASKS, S_BROKE, S_D0C2, S_FRESH, S_QUIET, S_UNNAMED, S_WRITES, T7 } from './fixtures/ids';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

type Session = CodingSessionsResponse['sessions'][number];
type Turn = NonNullable<CodingSessionResponse['turn']>;
type Step = CodingSessionResponse['steps'][number];

const session = (id: string, at: number, s: Pick<Session, 'title' | 'folder' | 'state'> & Partial<Session>): Session => ({
  id, agent: id.split(':')[0]!, waiting_in: null, state_since: at, last_activity_at: at, can_jump: true, work_id: null, ...s,
});

const SESSIONS: Session[] = [
  session(S_5E10, atS(14, 32, 6), { title: '清掉旧的构建目录，重新打一个发布包', folder: 'demo-app', state: 'awaiting_approval', waiting_in: 'desktop' }),
  session(S_ASKS, atS(14, 30), { title: '把支付回调里重复入账的问题查清楚，补上幂等校验和回归测试，再把结论写成一页给财务同事看的说明', folder: 'payments-callback-service-with-a-long-folder-name', state: 'awaiting_input', waiting_in: 'app' }),
  session(S_9A41, atS(14, 32), { title: null, folder: 'pipeline', state: 'running_tool' }),
  session(S_WRITES, atS(14, 31), { title: '上传重试', folder: 'orbit-web', state: 'thinking', can_jump: false }),
  session(S_QUIET, atS(12, 2), { title: '迁移旧的截图脚本', folder: 'tools', state: 'stale' }),
  session(S_D0C2, atS(14, 25), { title: '上传重试', folder: 'orbit', state: 'done', work_id: T7 }),
  session(S_BROKE, atS(13, 40), { title: '修复登录页的跳转', folder: 'orbit-web', state: 'error' }),
  session(S_FRESH, atS(11, 20), { title: '整理接口文档', folder: 'docs', state: 'idle' }),
  session(S_UNNAMED, atS(10, 5), { title: null, folder: null, state: 'quiet', can_jump: false }),
];

const turn = (started_at: number, t: Partial<Turn>): Turn => ({ asked: null, said: null, files: [], checks: [], left: [], started_at, ended_at: null, end: null, ...t });
const step = (at: number, role: Step['role'], text: string): Step => ({ at, role, text });

const DETAILS: Record<string, Partial<Omit<CodingSessionResponse, 'session'>>> = {
  [S_5E10]: {
    turn: turn(atS(14, 28), { asked: '把旧的构建目录清掉，重新打一个发布包', said: '准备删除 build/ 和 .build/release，然后重新构建。' }),
    steps: [step(atS(14, 28), 'user', '把旧的构建目录清掉，重新打一个发布包'), step(atS(14, 31), 'agent', '准备删除 build/ 和 .build/release，然后重新构建。')],
  },
  [S_ASKS]: {
    turn: turn(atS(14, 12), { asked: '支付回调偶尔会重复入账，查一下原因', said: '找到了：回调超时后渠道会重发，入账前没有查订单号。\n\n要用订单号做唯一键，还是加一张去重表？', files: ['src/callback/handler.ts'] }),
    steps: [step(atS(14, 12), 'user', '支付回调偶尔会重复入账，查一下原因'), step(atS(14, 14), 'tool', 'src/callback/handler.ts'), step(atS(14, 30), 'agent', '要用订单号做唯一键，还是加一张去重表？')],
  },
  [S_9A41]: {
    turn: turn(atS(14, 26), { asked: '把夜间任务的并发调到 8，再跑一遍', files: ['config/nightly.yaml', 'src/scheduler.py'], checks: [{ command: 'pytest tests/test_scheduler.py', result: 'passed' }] }),
    steps: [step(atS(14, 26), 'user', '把夜间任务的并发调到 8，再跑一遍'), step(atS(14, 29), 'tool', 'pytest tests/test_scheduler.py'), step(atS(14, 31), 'result', '18 passed')],
  },
  [S_WRITES]: { turn: turn(atS(14, 31), { asked: '网页端也加上同样的重试' }), steps: [step(atS(14, 31), 'user', '网页端也加上同样的重试')] },
  [S_QUIET]: { turn: turn(atS(11, 50), { asked: '把旧的截图脚本迁到新的目录', said: '脚本搬完了，还在等依赖安装。' }), steps: [step(atS(11, 50), 'user', '把旧的截图脚本迁到新的目录')] },
  [S_D0C2]: {
    turn: turn(atS(14, 10), {
      asked: '上传失败时自动重试三次，每次间隔翻倍；第三次还失败就提示用户，并把失败的文件留在列表里，方便稍后再传一次',
      said: '重试加好了：\n\n- 间隔 1、2、4 秒，网络恢复后立即重试\n- 三次都失败会提示，文件留在列表里\n\n`upload.e2e.ts` 里有一条用例没过，是测试服务器没有启动。',
      files: ['src/upload/retry.ts', 'src/upload/queue.ts', 'src/components/upload/list/items/failed/FailedUploadListItemWithRetryAction.tsx', 'tests/upload.test.ts', 'tests/e2e/upload.e2e.ts'],
      checks: [
        { command: 'npm test -- upload', result: 'passed' },
        { command: 'npx playwright test tests/e2e/upload.e2e.ts --project=chromium --reporter=list --retries=2 --workers=1', result: 'failed' },
        { command: 'npm run lint', result: 'unknown' },
      ],
      left: ['启动测试服务器后重跑 upload.e2e.ts', '更新上传说明里的截图'],
      ended_at: atS(14, 25), end: 'done',
    }),
    steps: [step(atS(14, 18), 'tool', 'npm test -- upload'), step(atS(14, 19), 'result', '** 24 passed **\n\n  tests/upload.test.ts  1.2s'),
      step(atS(14, 25), 'agent', '**重试加好了**，间隔 1、2、4 秒：\n\n| 情况 | 处理 |\n|---|---|\n| 网络恢复 | 立即重试 |\n| 三次都失败 | 提示，文件留在列表里 |\n\n`upload.e2e.ts` 里有一条用例没过，是测试服务器没有启动。')],
    earlier: 48213,
  },
  [S_BROKE]: {
    turn: turn(atS(13, 31), { asked: '登录后没有回到原来的页面，修一下', said: '改了跳转参数，运行测试时连接中断。', files: ['src/login/redirect.ts'], checks: [{ command: 'npm test -- login', result: 'failed' }], ended_at: atS(13, 40), end: 'failed' }),
    steps: [step(atS(13, 31), 'user', '登录后没有回到原来的页面，修一下')],
  },
  [S_FRESH]: { unread: 'nothing_shared' },
  [S_UNNAMED]: { unread: 'no_log' },
};
/** What S_D0C2's `earlier` leads to. */
const EARLIER: Step[] = [step(atS(14, 10), 'user', '上传失败时自动重试三次，每次间隔翻倍'), step(atS(14, 12), 'tool', 'src/upload/queue.ts')];

const READING: Record<string, CodingSessionsResponse['reading']> = { 'sessions-off': 'not_allowed', 'sessions-paused': 'paused' };

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/coding-sessions',
    handler: () => {
      if (hashQuery().get('state') === 'error') return bad('internal_error', 500);
      const reading = READING[hashQuery().get('demo') ?? ''] ?? 'on';
      return ok({ reading, sessions: reading === 'on' ? SESSIONS : [] });
    },
  },
  {
    method: 'GET',
    path: '/coding-sessions/:id',
    handler: ({ params, query }) => {
      const found = SESSIONS.find((s) => s.id === params.id);
      if (!found) return bad('unknown_session', 404);
      const body = { session: found, turn: null, steps: [], earlier: null, unread: null, ...DETAILS[found.id] };
      return ok(query.get('before') === null ? body : { ...body, steps: EARLIER, earlier: null });
    },
  },
];
