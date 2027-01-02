import { useQueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DailiesResponse } from '../../src/bridge/agentd-routes.generated';
import { createFakeBridge } from '../../src/bridge/fake';
import { followSettings } from '../../src/data/accessReset';
import { demoNative } from '../../src/mock/settings';
import { DailiesRows } from '../../src/pages/settings/groups/Dailies';
import { SRowCompactScope } from '../../src/ui';
import { isDisabled, whyOff } from './dom';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';
import { InFeatures, SettingsHost } from './settingsHarness';

beforeEach(() => pluginsOn());
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

type Endfield = Omit<DailiesResponse['endfield'], 'run' | 'last'>;
const NONE: Endfield = { folder: null, configs: [], config: null, problem: 'no_folder' };
/** Arknights is the picked game when it is given. */
const both = (endfield: Endfield, arknights?: Partial<DailiesResponse['arknights']>): DailiesResponse => ({
  game: arknights ? 'arknights' : 'endfield', tell_progress: false,
  endfield: { ...endfield, run: null, last: null },
  arknights: {
    problem: null, program: '/opt/homebrew/bin/maa', picked: false, configs: ['我的日常'], config: null, tasks: ['Recruit', 'Infrast', 'Mall', 'Fight', 'Award'], stage: '', server: 'Official',
    connections: ['maa_cli', 'PlayCover', 'MuMuPro', 'ADB'], connection: 'MuMuPro', address: '', run: null, last: null, ...arknights,
  },
});

type Reply = { status: number; body: unknown };

/** `now`: what agentd holds; `run`: its answer to a start or a stop. */
async function page(now: () => DailiesResponse, save: (body: unknown) => void = () => {}, run: (body: unknown) => Reply = () => ({ status: 200, body: now() }), extra?: ReactNode) {
  const asked: string[] = [];
  const ask = (what: string) => <T,>(answer: () => T) => (asked.push(what), answer());
  const bridge = createFakeBridge({ surface: 'main', still: true, routes: [
    { method: 'GET', path: '/dailies', handler: () => ask('GET')(() => ({ status: 200, body: now() })) },
    { method: 'GET', path: '/dailies/run', handler: () => ask('RUNS')(() => ({ status: 200, body: { endfield: now().endfield.run, arknights: now().arknights.run } })) },
    { method: 'PUT', path: '/dailies', handler: ({ body }) => ask('PUT')(() => (save(body), { status: 200, body: now() })) },
    { method: 'POST', path: '/dailies/run', handler: ({ body }) => ask('POST')(() => run(body)) },
  ] });
  window.agenticComplex = bridge;
  render(
    <InFeatures>
      <SettingsHost native={await demoNative()} recheckPerms={async () => 'denied'}>
        {extra}
        <SRowCompactScope><DailiesRows /></SRowCompactScope>
      </SettingsHost>
    </InFeatures>,
  );
  await waitFor(() => screen.getByRole('radiogroup', { name: '刷哪个游戏' }));
  return { bridge, asked };
}

const mount = async (first: Endfield, answer: (body: unknown) => Endfield = () => first) => {
  let at = first;
  return (await page(() => both(at), (body) => void (at = answer(body)))).bridge;
};

const row = (name: string) => within(screen.getByRole('group', { name }));
const pick = async (label: string, option: string) => {
  fireEvent.click(screen.getByRole('button', { name: label }));
  await act(async () => fireEvent.click(screen.getByRole('option', { name: option })));
};

it('hands the picked folder on as a handle and shows what is in it', async () => {
  const sent: unknown[] = [];
  const bridge = await mount(NONE, (body) => {
    sent.push(body);
    return { folder: '/Games/MaaEnd', configs: ['日常', '周本'], config: null, problem: 'no_config' };
  });
  const handle = { handle: 'H', displayName: 'MaaEnd' };
  const pick = vi.spyOn(bridge.files, 'pickFolder').mockResolvedValue(handle as never);
  await screen.findByText('还没选；先从官网下载 MaaEnd，解压后选它所在的文件夹');
  const config = screen.getByRole('button', { name: '运行的配置' });
  expect([isDisabled(config), whyOff(config)]).toEqual([true, '先选好 MaaEnd 所在的文件夹']);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '选择文件夹' })));
  await screen.findByText('/Games/MaaEnd');
  screen.getByText('MaaEnd 里有几份配置，请选一份');
  expect([pick.mock.calls, sent]).toEqual([[[{ purpose: 'dailies_folder' }]], [{ game: 'endfield', folder: handle }]]);
});

it('shows a configuration MaaEnd no longer has, and saves another one', async () => {
  const sent: unknown[] = [];
  await mount({ folder: '/Games/MaaEnd', configs: ['周本'], config: '日常', problem: 'config_gone' }, (body) => {
    sent.push(body);
    return { folder: '/Games/MaaEnd', configs: ['周本'], config: '周本', problem: null };
  });
  await screen.findByText('MaaEnd 里已经没有这份配置，请重新选一份');
  const select = screen.getByRole('button', { name: /^运行的配置/ });
  expect(select.textContent).toContain('日常');
  fireEvent.click(select);
  await act(async () => fireEvent.click(screen.getByRole('option', { name: '周本' })));
  await waitFor(() => expect(sent).toEqual([{ game: 'endfield', config: '周本' }]));
  await screen.findByText(/^在 MaaEnd 里配好的任务清单/);
});

it('opens the official download page', async () => {
  const bridge = await mount(NONE);
  const open = vi.spyOn(bridge.open, 'url').mockResolvedValue(undefined);
  fireEvent.click(await screen.findByRole('button', { name: '去官网下载' }));
  expect(open).toHaveBeenCalledWith('https://github.com/MaaEnd/MaaEnd/releases/latest');
});

it('starts a game, follows it by its run alone until it is over, and then reads everything anew', async () => {
  const names = ['开始游戏', '基建换班'];
  const run = (state: 'preparing' | 'running', stop_asked = false): DailiesResponse['arknights']['run'] => ({
    config: '标准日常', state, stop_asked, done: state === 'running' ? 1 : 0, total: 2,
    tasks: names.map((name, i) => ({ name, state: state === 'running' ? (i ? 'running' : 'succeeded') : 'pending' })),
  });
  let arknights: Partial<DailiesResponse['arknights']> = {};
  const { asked } = await page(() => both(NONE, arknights), undefined, (body) => {
    arknights = { run: run('preparing', (body as { action: string }).action === 'stop') };
    return { status: 200, body: both(NONE, arknights) };
  });
  await screen.findByText('可以开始');
  const game = row('明日方舟');
  await act(async () => fireEvent.click(game.getByRole('button', { name: '开始' })));
  await game.findByText('正在连接游戏');
  arknights = { run: run('running') };
  await game.findByText('正在做：基建换班（第 2 项，共 2 项）', undefined, { timeout: 4000 });
  expect(asked).toEqual(['GET', 'POST', ...asked.slice(2).map(() => 'RUNS')]);
  await act(async () => fireEvent.click(game.getByRole('button', { name: '停下' })));
  await waitFor(() => expect(game.getByRole('button', { name: '正在停下' }).getAttribute('aria-busy')).toBe('true'));
  arknights = { configs: ['我的日常', '周本'], last: { config: '标准日常', state: 'failed', done: 2, total: 2, at: Date.now() / 1000, tasks: names.map((name, i) => ({ name, state: i ? 'failed' : 'succeeded' })) } };
  await game.findByText(/^今天 .*，2 项里有 1 项没做成$/, undefined, { timeout: 4000 });
  fireEvent.click(game.getByRole('button', { name: /上次每一项的结果/ }));
  within(game.getByRole('group', { name: '基建换班' })).getByText('没做成');
  expect(asked.filter((a) => a !== 'RUNS')).toEqual(['GET', 'POST', 'POST', 'GET']);
  await pick('任务清单', '周本');
}, 15_000);

it('starts only after the changes made before it are saved', async () => {
  let saved!: () => void;
  const { bridge, asked } = await page(() => both(NONE, {}));
  await screen.findByText('可以开始');
  const request = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation((...r: Parameters<typeof request>) => (r[0] === 'PUT' ? new Promise<void>((go) => (saved = go)).then(() => request(...r)) : request(...r)) as never);
  await act(async () => fireEvent.click(screen.getByRole('switch', { name: '公开招募' })));
  await act(async () => fireEvent.click(row('明日方舟').getByRole('button', { name: '开始' })));
  expect(asked).not.toContain('POST');
  await act(async () => saved());
  await waitFor(() => expect(asked.slice(-2)).toEqual(['PUT', 'POST']));
});

it('looks again when the window gets the focus back', async () => {
  let at = both(NONE, {});
  await page(() => at);
  await screen.findByText('可以开始');
  at = both(NONE, { run: { config: '标准日常', state: 'preparing', stop_asked: false, done: 0, total: 1, tasks: [{ name: '开始游戏', state: 'pending' }] } });
  await act(async () => void window.dispatchEvent(new Event('focus')));
  await screen.findByRole('button', { name: '停下' });
});

it('saves nothing for the line that asks to pick a configuration', async () => {
  const sent: unknown[] = [];
  await mount({ folder: '/Games/MaaEnd', configs: ['日常', '周本'], config: null, problem: 'no_config' }, (body) => (sent.push(body), NONE));
  await screen.findByText('MaaEnd 里有几份配置，请选一份');
  fireEvent.click(screen.getByRole('button', { name: /^运行的配置/ }));
  await act(async () => fireEvent.click(screen.getByRole('option', { name: '请选择' })));
  expect(sent).toEqual([]);
});

it('says in the game\'s row why it did not start', async () => {
  await page(() => both(NONE, {}), undefined, () => ({ status: 409, body: { error: 'nothing_today' } }));
  await screen.findByText('可以开始');
  const game = row('明日方舟');
  await act(async () => fireEvent.click(game.getByRole('button', { name: '开始' })));
  await game.findByText('没能开始：这份清单里现在没有要做的');
});

it('asks for the game first, then shows only what belongs to it', async () => {
  const sent: unknown[] = [];
  let now = both(NONE);
  await page(() => now, (body) => {
    sent.push(body);
    now = both(NONE, {});
  });
  await screen.findByText('还没选；先从官网下载 MaaEnd，解压后选它所在的文件夹');
  expect(row('终末地').getByRole('button', { name: '开始' }).getAttribute('aria-disabled')).toBe('true');
  expect(screen.queryByRole('group', { name: 'maa-cli 程序' })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole('radio', { name: '明日方舟' })));
  await screen.findByRole('group', { name: 'maa-cli 程序' });
  expect(screen.queryByRole('group', { name: 'MaaEnd 所在文件夹' })).toBeNull();
  await waitFor(() => expect(sent).toEqual([{ game: 'arknights' }]));
});

it('keeps PlayCover from the Bilibili server, and says why', async () => {
  const sent: unknown[] = [];
  let arknights: Partial<DailiesResponse['arknights']> = { server: 'Bilibili' };
  await page(() => both(NONE, arknights), (body) => sent.push(body));
  await screen.findByRole('button', { name: '游戏在哪里' });
  await pick('游戏在哪里', 'PlayCover（B 服不能用）');
  expect(sent).toEqual([]);
  cleanup();
  arknights = { problem: 'no_playcover', server: 'Bilibili', connection: 'PlayCover' };
  await page(() => both(NONE, arknights));
  await screen.findByText('B 服不能用 PlayCover，maa-cli 不支持，请换一个');
  expect(row('明日方舟').getByRole('button', { name: '开始' }).getAttribute('aria-disabled')).toBe('true');
});

it('shows the tasks, the stage and the server only for the standard dailies', async () => {
  let arknights: Partial<DailiesResponse['arknights']> = {};
  const sent: unknown[] = [];
  await page(() => both(NONE, arknights), (body) => {
    sent.push(body);
    const { game: _, ...set } = body as { game: string };
    arknights = { ...arknights, ...set };
  });
  await act(async () => fireEvent.click(await screen.findByRole('switch', { name: '公开招募' })));
  await waitFor(() => expect(sent).toEqual([{ game: 'arknights', tasks: ['Infrast', 'Mall', 'Fight', 'Award'] }]));
  await pick('任务清单', '我的日常');
  await waitFor(() => expect(sent.at(-1)).toEqual({ game: 'arknights', config: '我的日常' }));
  for (const name of ['做哪些', '刷理智的关卡', '服务器']) expect(screen.queryByRole('group', { name })).toBeNull();
  await pick('任务清单', '标准日常');
  await waitFor(() => expect(sent.at(-1)).toEqual({ game: 'arknights', config: null }));
  screen.getByRole('group', { name: '服务器' });
});

it('switches her reports of each task, whichever game is shown', async () => {
  let now = both(NONE, {});
  const saved: unknown[] = [];
  await page(() => now, (body) => { saved.push(body); now = { ...now, tell_progress: true }; });
  const toggle = await screen.findByRole('switch', { name: '刷日常时报告进度' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  await waitFor(() => expect(saved).toEqual([{ game: 'arknights', tell_progress: true }]));
  await waitFor(() => expect(screen.getByRole('switch', { name: '刷日常时报告进度' }).getAttribute('aria-checked')).toBe('true'));
});

it('asks agentd nothing while the feature is off', async () => {
  setPlugins({});
  const { asked } = await page(() => both(NONE));
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(asked).toEqual([]);
  for (const name of ['刷哪个游戏', '终末地', 'MaaEnd 所在文件夹']) expect(screen.getByRole('group', { name }).getAttribute('aria-disabled')).toBe('true');
});

it('reads dailies again when she changes them elsewhere, even while the other game runs', async () => {
  const running: DailiesResponse['endfield']['run'] = { config: '日常', state: 'running', stop_asked: false, done: 0, total: 1, tasks: [{ name: '收取邮件', state: 'running' }] };
  let arknights: Partial<DailiesResponse['arknights']> = {};
  const sent: unknown[] = [];
  let changed!: (ids: string[]) => void;
  const Follow = () => {
    const client = useQueryClient();
    useEffect(() => followSettings(client, (cb) => ((changed = (ids) => cb({ ids })), () => {})), [client]);
    return null;
  };
  await page(
    () => ({ ...both(NONE, arknights), endfield: { ...NONE, run: running, last: null } }),
    (body) => { sent.push(body); const { game: _, ...set } = body as { game: string }; arknights = { ...arknights, ...set }; },
    undefined,
    <Follow />,
  );
  await screen.findByRole('switch', { name: '刷理智' });
  arknights = { tasks: ['Recruit', 'Infrast', 'Mall', 'Award'] };
  await act(async () => changed(['dailies']));
  await waitFor(() => expect(screen.getByRole('switch', { name: '刷理智' }).getAttribute('aria-checked')).toBe('false'));
  await act(async () => fireEvent.click(screen.getByRole('switch', { name: '公开招募' })));
  await waitFor(() => expect(sent).toEqual([{ game: 'arknights', tasks: ['Infrast', 'Mall', 'Award'] }]));
});
