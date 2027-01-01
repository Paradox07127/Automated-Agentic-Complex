// A choice whose component is not in the app: asked with its size, handed to the shell with what to save after it
// (app/electron/test/start-installs.test.ts), and never silent.
import { useState, type ReactNode } from 'react';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentInUse } from '../../src/bridge/components';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { SERVICE_COMPONENT, type StartInstalls, type WireComponentEntry, type WireComponentJob, type WireComponents } from '../../../protocol/ui-bridge/components.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { demoNative } from '../../src/mock/settings';
import { FeaturesPage } from '../../src/pages/features/Page';
import { ServiceCards, useServices } from '../../src/pages/settings/groups/ServicesData';
import { CmdPalette } from '../../src/shell/CmdPalette';
import type { PluginFlipRequest } from '../../src/shell/CmdPalette.data';
import { useFirstUses } from '../../src/pages/settings/groups/Components';
import { followInstalls } from '../../src/pages/settings/firstUse';
import { FlipHost } from '../../src/pages/settings/FlipHost';
import { Layout } from '../../src/shell/Layout';
import { visibleRoutes } from '../../src/shell/registry';
import { ToastHost } from '../../src/shell/toast';
import { SRowCompactScope } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset, pluginsSaved, setPlugins } from './plugins';
import { SettingsHost } from './settingsHarness';
import { WithQuery } from './withQuery';

const entry = (id: string, title: string): WireComponentEntry => ({
  id, version: '1.1.0', platform: 'macos-arm64', kind: 'engine', title, description: '', bytes: 100e6, installed_bytes: 1, requires: {}, publisher: '', revoked: null, installable: true, needs_app: false,
});

/** agentd's store and the shell's components: nothing in the app, an index with both. */
let app: { used: ComponentInUse[]; body: WireComponents };
/** Every settings.save and every ask to the shell or for the index, in order. */
let sent: unknown[][];
/** The shell says how its downloads are. */
let tell: (installs: StartInstalls) => Promise<void>;
const at = (id: string, state: WireComponentJob['state'], reason: string | null = null): WireComponentJob => ({ id, version: '1.0.0', state, fraction: 0.42, bytes: null, reason });

function bridge() {
  const reply = () => ({ status: 200, body: app.body });
  const routes: MockRoute[] = [
    { method: 'GET', path: '/components', handler: reply },
    { method: 'POST', path: '/components/refresh', handler: () => (sent.push(['refresh']), reply()) },
  ];
  const fake = window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  const { save } = fake.settings, { onRuntime } = fake.app;
  const tellers = new Set<(installs: StartInstalls) => void>();
  fake.app.onRuntime = (cb) => {
    let last: RuntimeSnapshot | null = null, installs: StartInstalls = {};
    const teller = (next: StartInstalls) => { installs = next; if (last) cb({ ...last, installs }); };
    tellers.add(teller);
    const off = onRuntime((s) => { last = s; cb({ ...s, installs }); });
    return () => { tellers.delete(teller); off(); };
  };
  tell = (installs) => act(async () => { for (const t of tellers) t(installs); await vi.advanceTimersByTimeAsync(0); });
  fake.components.list = async () => app.used;
  fake.components.install = async (id, changes) => { sent.push(['install', id, changes]); void tell({ [id]: at(id, 'downloading') }); return null; };
  fake.components.cancel = async (id) => { sent.push(['cancel', id]); void tell({}); return true; };
  fake.settings.save = (changes) => (sent.push(['save', changes]), save(changes));
  sent = [];
}

const pass = (ms = 1000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (el: Element) => act(async () => { fireEvent.click(el); await vi.advanceTimersByTimeAsync(0); });
const go = async () => click(screen.getByRole('button', { name: '下载并安装' }));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  app = { used: [], body: { store: { installed: [] }, index: { state: 'ready', reason: null, at: null, url_set: true }, jobs: [],
    available: [entry('voice.gsv', 'g'), entry('props.cardtable', 'c')] } };
  bridge();
});
afterEach(() => {
  cleanup();
  useFirstUses.setState({}, true);
  pluginsReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete window.agenticComplex;
  window.location.hash = '';
});

describe('GPT-SoVITS with 应用内置', () => {
  function Cards() {
    return <SRowCompactScope><ServiceCards s={useServices()} ids={['tts']} /></SRowCompactScope>;
  }
  async function draw() {
    pluginsOn();
    const native = await demoNative();
    native.saved.voiceProvider = 'breeze_cpp';
    const host = render(<SettingsHost native={native}><Cards /></SettingsHost>);
    await pass(0);
    return host;
  }
  beforeEach(followInstalls);
  const pick = async () => {
    await click(screen.getByRole('button', { name: '语音合成接口' }));
    await click(screen.getByRole('option', { name: 'GPT-SoVITS 接口' }));
  };
  const line = () => screen.getByRole('group', { name: 'GPT-SoVITS 引擎' });

  it('asks with the size, hands the choice to the shell, and tells once it is installed', async () => {
    await draw();
    await pick();
    expect(screen.getByRole('dialog', { name: '先下载 GPT-SoVITS 引擎？' }).textContent).toContain('100 MB');
    expect(sent).toEqual([]);
    await go();
    await pass();
    expect(line().textContent).toContain('42%');
    app.used = [{ id: 'voice.gsv', version: '1.0.0', bytes: 1, source: 'store' }];
    await tell({});
    expect(screen.getByText(/GPT-SoVITS 引擎.*已/)).toBeTruthy();
    expect(sent).toEqual([['install', 'voice.gsv', { voiceProvider: 'gsv_cpp' }]]);
  });

  it('says that a download was canceled or why it failed, and asks again on 重试', async () => {
    await draw();
    await pick();
    await go();
    await click(within(line()).getByRole('button', { name: '取消下载 GPT-SoVITS 引擎' }));
    expect(screen.getByText('已取消下载 GPT-SoVITS 引擎，没有改动')).toBeTruthy();
    await pick();
    await go();
    await tell({ 'voice.gsv': at('voice.gsv', 'failed', 'disk_space') });
    expect(line().textContent).toContain('安装失败：磁盘空间不足');
    render(<ToastHost />);
    expect(screen.getAllByText(/安装失败：磁盘空间不足/)).toHaveLength(1);
    await click(within(line()).getByRole('button', { name: '重试' }));
    expect(screen.getByRole('dialog').textContent).toContain('100 MB');
    expect(sent.map(([what]) => what)).toEqual(['install', 'cancel', 'install']);
  });

  it('shows the progress again on return, and tells a failure in a notice while the page is left', async () => {
    const host = await draw();
    await pick();
    await go();
    host.unmount();
    const back = await draw();
    expect(line().textContent).toContain('42%');
    back.unmount();
    // The picture of the page that leaves still has the row.
    render(<><div data-page-exit="settings"><p id="set-use_voice.gsv" /></div><ToastHost /></>);
    await tell({ 'voice.gsv': at('voice.gsv', 'failed', 'sha256') });
    expect(screen.getByText(/GPT-SoVITS 引擎.*校验不符/)).toBeTruthy();
  });

  it.each<[string, Partial<WireComponents>, string, boolean]>([
    ['no entry', { available: [] }, '现在下载不了：还没有适合这台电脑的版本', true],
    ['an index that could not be read', { available: [], index: { state: 'failed', reason: 'fetch', at: null, url_set: true } }, '现在下载不了：无法连接', true],
    ['no index', { available: [], index: { state: 'absent', reason: null, at: null, url_set: false } }, '现在下载不了：这个版本的应用没有下载目录', false],
  ])('with %s says that it cannot be downloaded and why, and installs nothing', async (_, over, text, reads) => {
    app.body = { ...app.body, ...over };
    await draw();
    await pick();
    expect(line().textContent).toContain(text);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent).toEqual(reads ? [['refresh']] : []);
    app.body = { ...app.body, available: [entry('voice.gsv', 'g')] };
    if (!reads) return void expect(within(line()).queryByRole('button', { name: '重试' })).toBeNull();
    await click(within(line()).getByRole('button', { name: '重试' }));
    expect(screen.getByRole('dialog').textContent).toContain('100 MB');
  });

  it('still leads to a service of the user\'s own without the download', async () => {
    await draw();
    await pick();
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '改用自己的服务地址' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'GPT-SoVITS 接口 地址' })).toBeTruthy();
    expect(sent).toEqual([]);
  });
});

describe('和角色打牌', () => {
  async function page(node: ReactNode = <FeaturesPage />) {
    setPlugins({ 'plugins.light_ai': true, 'plugins.card_game': false });
    await pluginsSaved();
    sent = [];
    const router = createRouter({ routeTree: createRootRoute({ component: () => node }), history: createMemoryHistory({ initialEntries: ['/?still=1&item=plugins.card_game'] }) });
    followInstalls();
    render(<WithQuery><RouterProvider router={router} /><ToastHost /></WithQuery>);
    await pass(0);
  }

  it('is turned on by the shell once the card table is installed', async () => {
    await page();
    await click(await within(await screen.findByRole('complementary')).findByRole('switch', { name: '和角色打牌' }));
    expect(screen.getByRole('dialog', { name: '先下载牌桌素材？' }).textContent).toContain('100 MB');
    await go();
    await pass();
    expect(screen.getByRole('complementary').textContent).toContain('42%');
    expect(sent).toEqual([['install', 'props.cardtable', { 'plugins.card_game': true }]]);
  });

  it('stops the download from its details', async () => {
    await page();
    const panel = await screen.findByRole('complementary');
    await click(await within(panel).findByRole('switch', { name: '和角色打牌' }));
    await go();
    await pass();
    await click(within(panel).getByRole('button', { name: '取消下载牌桌素材' }));
    expect(sent.map(([what]) => what)).toEqual(['install', 'cancel']);
  });

  it('turned on in ⌘K without the card table asks to download it, and saves nothing before', async () => {
    function Palette() {
      const [flip, setFlip] = useState<PluginFlipRequest | null>(null);
      return <><CmdPalette routes={visibleRoutes(true)} onClose={() => {}} onFlip={setFlip} />{flip && <FlipHost request={flip} />}</>;
    }
    await page(<Palette />);
    fireEvent.change(screen.getByRole('combobox', { name: '命令' }), { target: { value: '打牌' } });
    await click(await screen.findByRole('option', { name: /^开启 和角色打牌/ }));
    expect(await screen.findByRole('dialog', { name: '先下载牌桌素材？' })).toBeTruthy();
    expect(sent).toEqual([]);
  });
});

describe('动作生成', () => {
  async function flip(found = true) {
    setPlugins({ 'plugins.light_ai': true, 'plugins.motion_generation': false });
    await pluginsSaved();
    app.body = { ...app.body, available: found ? [{ ...entry(SERVICE_COMPONENT.motion, 'm'), version: '1.2.0' }] : [], index: found ? app.body.index : { state: 'failed', reason: 'fetch', at: null, url_set: true } };
    sent = [];
    const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&item=plugins.motion_generation'] }) });
    render(<WithQuery><RouterProvider router={router} /></WithQuery>);
    await pass(0);
    await click(await within(await screen.findByRole('complementary')).findByRole('switch', { name: '动作生成' }));
  }

  it('asks to install its component first, with the size, and leaves the switch to the shell', async () => {
    await flip();
    expect(screen.getByRole('dialog').textContent).toContain('100 MB');
    expect(sent).toEqual([]);
    await go();
    expect(sent).toEqual([['install', SERVICE_COMPONENT.motion, { 'plugins.motion_generation': true }]]);
  });

  it.each([['asked', true], ['with none to download', false]])('is turned on at once for a service of the user\'s own, %s', async (_, found) => {
    await flip(found);
    sent = [];
    await click((found ? within(screen.getByRole('dialog')) : screen).getByRole('button', { name: '改用自己的服务地址' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent).toEqual([['save', { 'plugins.motion_generation': true }]]);
  });
});

it('shows the shell\'s own downloads in their details with 取消, tells how each ended', async () => {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/chat', component: () => <p>chat</p> }), createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage })]),
    history: createMemoryHistory({ initialEntries: ['/chat?still=1'] }),
  });
  pluginsOn('light_ai', 'voice', 'card_game');
  await pluginsSaved();
  sent = [];
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  await screen.findByText('chat');
  await tell({ 'props.cardtable': at('props.cardtable', 'downloading'), 'voice.gsv': at('voice.gsv', 'failed', 'sha256') });
  expect(await screen.findByText(/GPT-SoVITS 引擎.*校验不符/)).toBeTruthy();
  await act(async () => void (await router.navigate({ to: '/features', search: { still: '1', item: 'plugins.card_game' } as never })));
  const card = await screen.findByRole('complementary');
  expect(card.textContent).toContain('42%');
  expect(within(card).getByRole('button', { name: '取消下载牌桌素材' })).toBeTruthy();
  await tell({ 'props.cardtable': at('props.cardtable', 'installing') });
  await pass(3000);
  app.used = [{ id: 'props.cardtable', version: '1.0.0', bytes: 1, source: 'store' }];
  await tell({});
  await pass(0);
  expect(card.textContent).not.toMatch(/42%|正在安装/);
  expect(screen.getByText(/牌桌素材.*已/)).toBeTruthy();
  expect(sent).toEqual([]);
});
