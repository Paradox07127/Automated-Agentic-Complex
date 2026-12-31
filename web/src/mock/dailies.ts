// Mock endpoints for the daily tasks of the games (`agent/agentd/api/dailies.py`): Endfield's under way, Arknights' last run with a task that failed.
import type { DailiesResponse } from '../bridge/agentd-routes.generated';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

type Game = DailiesResponse['game'];
type Run = NonNullable<DailiesResponse[Game]['run']>;

const STANDARD = ['开始游戏', '公开招募', '基建换班', '信用商店', '刷理智', '领取奖励'];
let saved: DailiesResponse = {
  game: 'arknights', tell_progress: false,
  endfield: {
    problem: null, folder: '/Applications', configs: ['日常', '周本'], config: '日常', last: null,
    run: {
      config: '日常', state: 'running', stop_asked: false, done: 2, total: 5,
      tasks: [
        { name: '收取邮件', state: 'succeeded' }, { name: '基建收菜', state: 'succeeded' }, { name: '信用商店', state: 'running' },
        { name: '赠送礼物', state: 'pending' }, { name: '领取活跃度奖励', state: 'pending' },
      ],
    },
  },
  arknights: {
    problem: null, program: '/opt/homebrew/bin/maa', picked: false, configs: ['我的日常', '周末剿灭'], config: null,
    tasks: ['Recruit', 'Infrast', 'Mall', 'Fight', 'Award'], stage: '', server: 'Official',
    connections: ['maa_cli', 'PlayCover', 'MuMuPro', 'ADB'], connection: 'PlayCover', address: '', run: null,
    last: {
      config: '标准日常', state: 'failed', done: 6, total: 6, at: Date.now() / 1000 - 5 * 3600,
      tasks: STANDARD.map((name) => ({ name, state: name === '基建换班' ? 'failed' : 'succeeded' })),
    },
  },
};

const change = (game: Game, to: object, tell_progress = saved.tell_progress) => {
  saved = { ...saved, game, tell_progress, [game]: { ...saved[game], ...to } };
  return ok(saved);
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/dailies', handler: () => ok(saved) },
  { method: 'GET', path: '/dailies/run', handler: () => ok({ endfield: saved.endfield.run, arknights: saved.arknights.run }) },
  {
    method: 'PUT',
    path: '/dailies',
    handler: ({ body }) => {
      const { game, tell_progress, folder, program, ...rest } = body as { game: Game; tell_progress?: boolean; folder?: unknown; program?: unknown };
      return change(game, { ...rest, ...(folder !== undefined && { folder: '/Games/MaaEnd' }), ...(program !== undefined && { program: program === null ? '/opt/homebrew/bin/maa' : '/usr/local/bin/maa', picked: program !== null }), problem: null }, tell_progress);
    },
  },
  {
    method: 'POST',
    path: '/dailies/run',
    handler: ({ body }) => {
      const { game, action } = body as { game: Game; action: 'start' | 'stop' };
      const { run, config } = saved[game];
      if (action === 'start') {
        if (run) return bad('running', 409);
        const begun: Run = { config: config ?? '标准日常', state: 'preparing', stop_asked: false, done: 0, total: STANDARD.length, tasks: STANDARD.map((name) => ({ name, state: 'pending' })) };
        return change(game, { run: begun });
      }
      if (!run) return bad('not_running', 409);
      const { stop_asked: _, ...rest } = run;
      return change(game, { run: null, last: { ...rest, state: 'stopped', at: Date.now() / 1000 } });
    },
  },
];
