// Settings search over the 行为 and 画面 rows: a result lands on its own group and row.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginKey } from '../../src/shell/plugins';
import { setDevMode } from '../../src/shell/devMode';
import { mountPage } from './mountPage';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';

function mount() {
  mountPage(SettingsPage, '/?still=1&group=about');
}

async function search(q: string) {
  mount();
  fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: q } });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  localStorage.clear();
  window.location.hash = '';
});

it('a row of a plug-in\'s card opens 功能 at that row', async () => {
  await search('屏幕感知');
  fireEvent.click((await screen.findAllByRole('button', { name: /屏幕感知/ }))[0]!);
  await waitFor(() => expect(window.location.hash).toMatch(/^#\/features\?item=plugins\.screen_awareness/));
});

it.each([
  ['full', '贴图分辨率', '贴图分辨率'],
  ['full', 'pitch', '镜头角度'],
  ['bust', 'pitch', '镜头角度'],
])('scrolls to the visible control in %s when searching for %s', async (framing, query, title) => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  await window.agenticComplex.settings.save({ 'beh.framing': framing });
  setDevMode(false);
  const landed = new Set<Element>();
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { landed.add(this); });
  await search(query);
  fireEvent.click(await screen.findByRole('button', { name: query === 'pitch' ? /俯仰角度/ : /贴图分辨率/ }));
  const row = await screen.findByRole('group', { name: title });
  expect(landed.has(row)).toBe(true);
  if (query === 'pitch') {
    fireEvent.keyDown(within(row).getByRole('slider'), { key: 'ArrowUp' });
    const key = framing === 'full' ? 'rnd.pitch' : 'rnd.bustPitch';
    await waitFor(async () => expect((await window.agenticComplex!.settings.read()).saved[key]).toBeGreaterThan(0));
  }
});

it('lists card_game and water_play under the create section in search', async () => {
  await search('射流无人机');
  const water = (await screen.findAllByRole('button', { name: /射流无人机/ })).find((b) => b.textContent?.includes('功能'))!;
  expect(water.textContent).toContain('创作');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '和角色打牌' } });
  const card = await screen.findByRole('button', { name: /和角色打牌/ });
  expect(card.textContent).toContain('创作');
});

it('hides card-only rows from search while their plug-in is off', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  setPlugins({
    [pluginKey('watch_together')]: false,
    [pluginKey('voice')]: false,
    [pluginKey('dance')]: false,
  });
  await pluginsSaved();
  await search('看的窗口');
  expect(screen.queryByRole('button', { name: /看的窗口/ })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '语音合成' } });
  expect(screen.queryByRole('button', { name: /语音来源/ })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '舞蹈缓存' } });
  expect(screen.queryByRole('button', { name: /舞蹈缓存/ })).toBeNull();
});

it('hides errorReports when unavailable and hides dailies rows for the unselected game or addressless connection', async () => {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const realReq = fake.agentd.request.bind(fake.agentd);
  let dailiesBody = {
    game: 'endfield' as 'endfield' | 'arknights',
    tell_progress: false,
    endfield: { folder: '', configs: [], config: '', problem: null, run: null, last: null },
    arknights: { program: 'maa', picked: false, configs: [], config: null, tasks: [], stage: '', server: 'Official', connection: 'MacPlayTools', connections: ['MacPlayTools', 'PlayCover', 'ADB'], address: '', problem: null, run: null, last: null },
  };
  window.agenticComplex = {
    ...fake,
    app: { ...fake.app, errorReports: async () => ({ available: false, due: false, sent: [] }) },
    agentd: {
      ...fake.agentd,
      request: async (method, path, body, headers) =>
        path === '/dailies' ? ({ status: 200, body: dailiesBody } as never) : realReq(method, path, body, headers),
    },
  };
  pluginsOn('game_dailies');
  await pluginsSaved();
  await search('错误报告');
  await waitFor(() => expect(screen.queryByRole('button', { name: /错误报告/ })).toBeNull());

  fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '连接地址' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: /连接地址/ })).toBeNull());

  dailiesBody = { ...dailiesBody, game: 'arknights' };
  cleanup();
  await search('终末地');
  await waitFor(() => expect(screen.queryByRole('button', { name: /终末地/ })).toBeNull());
  fireEvent.change(screen.getByRole('textbox', { name: '搜索设置' }), { target: { value: '连接地址' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: /连接地址/ })).toBeNull());
});
