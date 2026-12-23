// 持续观察几条路由（character_agent/routes/observation_http.py、worklog_http.py）的回包；观察页的「简报」区块和设置 › 隐私读写简报这几条。
import type {
  ObservationBriefsResponse,
  ObservationBriefsSettingsResponse,
  ObservationSourcesResponse,
} from '../bridge/agentd-routes.generated';
import { atS } from './fixtures';
import type { MockRoute } from './types';
import { ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

const FAILED = 'obs-5c1d9e2a7b3f4c6d8e0a1b2c3d4e5f60';
const PASSED = 'obs-6d2e0f3b8c4a5d7e9f1b2c3d4e5f6a71';
const PAGE = { type: 'page', ts: atS(14, 31, 40), url_host: 'github.com', title: 'CI 运行', tab_id: 3 };

const SOURCES: ObservationSourcesResponse = {
  items: [
    { id: PASSED, revision: '5906d43b36160f8bf10b6c3624595752e31c79f42c4718c37278539942b507b4', origin: 'browser', at: atS(14, 31, 40), metadata: PAGE, total_chars: 6, excerpt: '本地重跑通过' },
    { id: FAILED, revision: 'd042161abb1a64b9dd55f2ea59f33581cb5e51cd13aceefbd0aa9fe1e83dc1e2', origin: 'browser', at: atS(14, 29, 50), metadata: PAGE, total_chars: 19, excerpt: '构建失败：render_test 超时' },
  ],
  next_cursor: null,
  coverage: 'retained_authorized_observations_and_work_events',
};

const WORK_ID = 'work-9d8c7b6a5f4e3d2c1b0a998877665544';
const WORK = {
  title: '核对渲染测试结果',
  summary: '对比构建失败和本地重跑结果，确认重跑通过，仍需核对集成门禁。',
  state: 'result_observed',
  evidence: [{ observation_id: PASSED, quote: '本地重跑通过' }, { observation_id: FAILED, quote: '构建失败' }],
};
const WORK_SOURCE = {
  id: WORK_ID, revision: WORK_ID, origin: 'work_event', at: atS(14, 32),
  metadata: { title: WORK.title, summary: WORK.summary, state: WORK.state },
  total_chars: JSON.stringify(WORK).length, excerpt: JSON.stringify(WORK),
};

/** services/worklog.py SETTINGS. */
const SETTINGS: ObservationBriefsSettingsResponse = { weekly: true, minute: 9 * 60 };

/** Yesterday's report (2026-10-28) and last week's (from Monday 2026-10-19). */
const BRIEFS: ObservationBriefsResponse = {
  settings: SETTINGS,
  attempts: [],
  reports: [
    {
      id: 'daily-2026-10-28',
      period: 'daily',
      date: '2026-10-28',
      generated_at: atS(9, 0, 4),
      headline: '预算报告改到第二版，构建失败查清了',
      projects: [
        { project: '预算报告', summary: '第二版换了表格模板，数字还没核对' },
        { project: '', summary: '订了周末去海边的民宿' },
      ],
      open_loops: ['预算报告的数字还没核对'],
      suggestions: ['先定预算报告的模板，再改数字'],
    },
    {
      id: 'weekly-2026-10-19',
      period: 'weekly',
      date: '2026-10-19',
      generated_at: 1792998000,
      headline: '这周大半时间在排查 HostLink 断线',
      projects: [{ project: 'HostLink', summary: '断线重连修好了' }],
      open_loops: [],
      suggestions: ['给断线重连补一条测试'],
    },
  ],
};

export const routes: MockRoute[] = [
  {
    method: 'GET', path: '/observation/sources', handler: ({ query }) => {
      const kind = query.get('kind');
      if (hashQuery().get('state') === 'empty') return ok({ ...SOURCES, items: [] });
      const items = kind === 'work_events' ? [WORK_SOURCE] : kind === 'raw' ? SOURCES.items : [WORK_SOURCE, ...SOURCES.items];
      const phrase = query.get('query')?.trim().toLowerCase() ?? '';
      return ok({ ...SOURCES, items: items.filter((item) => `${item.metadata.title} ${item.excerpt}`.toLowerCase().includes(phrase)) });
    },
  },
  {
    method: 'GET', path: '/observation/sources/:id', handler: ({ params }) => {
      const text = params.id === WORK_ID ? JSON.stringify(WORK) : SOURCES.items.find((item) => item.id === params.id)?.excerpt;
      return ok(text ? { text, next_offset: null } : { error: { code: 'source_unavailable' } });
    },
  },
  { method: 'GET', path: '/observation/briefs', handler: () => ok(BRIEFS) },
  { method: 'GET', path: '/observation/briefs/settings', handler: () => ok(SETTINGS) },
  { method: 'POST', path: '/observation/briefs/settings', handler: ({ body }) => ok({ ...SETTINGS, ...(body as object) }) },
  { method: 'POST', path: '/observation/briefs', handler: () => ({ status: 202, body: { id: 'daily-2026-10-28', state: 'completed' } }) },
  { method: 'DELETE', path: '/observation/briefs/:id', handler: ({ params }) => ok({ id: params.id, state: 'dismissed' }) },
];
