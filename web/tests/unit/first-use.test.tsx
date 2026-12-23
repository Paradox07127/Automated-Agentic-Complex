// A choice whose component is not in the app: asked with its size, saved only once its install is done, and never silent. One that is
// on already downloads by itself at the start.
import { useState, type ReactNode } from 'react';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentInUse } from '../../src/bridge/components';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import type { StartInstalls, WireComponentEntry, WireComponentJob, WireComponents } from '../../../protocol/ui-bridge/components.mts';
import { createFakeBridge } from '../../src/bridge/fake';
import type { MockRoute } from '../../src/mock/types';
import { demoNative } from '../../src/mock/settings';
import { FeaturesPage } from '../../src/pages/features/Page';
import { ServiceCards, useServices } from '../../src/pages/settings/groups/ServicesData';
import { CmdPalette } from '../../src/shell/CmdPalette';
import type { PluginFlipRequest } from '../../src/shell/CmdPalette.data';
import { FlipHost } from '../../src/pages/settings/FlipHost';
import { Layout } from '../../src/shell/Layout';
import { visibleRoutes } from '../../src/shell/registry';
import { ToastHost } from '../../src/shell/toast';
import { SRowCompactScope } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';
import { SettingsHost } from './settingsHarness';
import { WithQuery } from './withQuery';

const entry = (id: string, title: string): WireComponentEntry => ({
  id, version: '1.0.0', platform: 'macos-arm64', kind: 'engine', title, description: '', bytes: 100 * 1024 ** 2, installed_bytes: 1, url: '', sha256: '', requires: {}, publisher: '', revoked: null, installable: true,
});

/** agentd's store and the shell's components: nothing in the app, an index with both. */
let app: { used: ComponentInUse[]; body: WireComponents };
/** Every settings.save, POST /components/… and restart, in order. */
let sent: unknown[][];
const job = (state: WireComponentJob['state'], over: Partial<WireComponentJob> = {}) => {
  const at = { ...app.body.jobs[0]!, state, ...over };
  app.body = { ...app.body, jobs: [at], store: { installed: state === 'done' ? [{ id: at.id, version: at.version, bytes: 1, files: 1, platform: 'macos-arm64', broken: null }] : [] } };
};

function bridge() {
  const reply = () => ({ status: 200, body: app.body });
  const routes: MockRoute[] = [
    { method: 'GET', path: '/components', handler: reply },
    { method: 'POST', path: '/components/refresh', handler: () => (sent.push(['refresh']), reply()) },
    { method: 'POST', path: '/components/install', handler: ({ body }) => {
      const { id, version } = body as { id: string; version: string };
      sent.push(['install', id]);
      app.body = { ...app.body, jobs: [{ id, version, op: 'install', state: 'downloading', fraction: 0.42, reason: null }] };
      return reply();
    } },
    { method: 'POST', path: '/components/cancel', handler: () => (sent.push(['cancel']), (app.body = { ...app.body, jobs: [] }), reply()) },
  ];
  const fake = window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  const { save } = fake.settings;
  fake.components.list = async () => app.used;
  fake.settings.save = (changes) => (sent.push(['save', changes]), save(changes));
  fake.supervisor.restart = async () => {
    sent.push(['restart']);
    app.used = app.body.jobs.filter((j) => j.state === 'done').map((j) => ({ id: j.id, version: j.version, bytes: 1, source: 'store' }));
  };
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
  beforeEach(() => void render(<ToastHost />));
  const pick = async () => {
    await click(screen.getByRole('button', { name: '语音合成接口' }));
    await click(screen.getByRole('option', { name: 'GPT-SoVITS 接口' }));
  };
  const line = () => screen.getByRole('group', { name: 'GPT-SoVITS 引擎' });

  it('asks with the size, shows the progress, and saves the choice once, when the install is done', async () => {
    await draw();
    await pick();
    expect(screen.getByRole('dialog', { name: '先下载GPT-SoVITS 引擎？' }).textContent).toContain('100 MB');
    expect(sent).toEqual([]);
    await go();
    await pass();
    expect(line().textContent).toContain('42%');
    expect(sent).toEqual([['install', 'voice.gsv']]);
    job('done');
    await pass();
    await pass(5000);
    expect(sent).toEqual([['install', 'voice.gsv'], ['save', { voiceProvider: 'gsv_cpp' }], ['restart']]);
  });

  it('saves nothing after 取消 or a failure, says why, and downloads again on 重试', async () => {
    await draw();
    await pick();
    await go();
    await click(within(line()).getByRole('button', { name: '取消下载GPT-SoVITS 引擎' }));
    expect(screen.getByText('已取消下载GPT-SoVITS 引擎，没有改动')).toBeTruthy();
    await pick();
    await go();
    job('failed', { reason: 'disk_space' });
    await pass();
    expect(line().textContent).toContain('安装失败：磁盘空间不足');
    expect(sent).toEqual([['install', 'voice.gsv'], ['cancel'], ['install', 'voice.gsv']]);
    await click(within(line()).getByRole('button', { name: '重试' }));
    expect(screen.getByRole('dialog').textContent).toContain('100 MB');
  });

  it('saves the choice with the page left, shows the progress on return, and tells a failure there on any page', async () => {
    const host = await draw();
    await pick();
    await go();
    host.unmount();
    await pass();
    const back = await draw();
    expect(line().textContent).toContain('42%');
    back.unmount();
    job('done');
    await pass();
    expect(sent).toEqual([['install', 'voice.gsv'], ['save', { voiceProvider: 'gsv_cpp' }], ['restart']]);

    app.used = [];
    const again = await draw();
    await pick();
    await go();
    again.unmount();
    job('failed', { reason: 'sha256' });
    await pass();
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

  it('downloads again when the backend restarted under it', async () => {
    await draw();
    await pick();
    await go();
    app.body = { ...app.body, jobs: [] };
    await pass();
    expect(line().textContent).toContain('42%');
    job('done');
    await pass();
    expect(sent).toEqual([['install', 'voice.gsv'], ['install', 'voice.gsv'], ['save', { voiceProvider: 'gsv_cpp' }], ['restart']]);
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
    pluginsOn('light_ai');
    await pluginsSaved();
    sent = [];
    const router = createRouter({ routeTree: createRootRoute({ component: () => node }), history: createMemoryHistory({ initialEntries: ['/?still=1&item=plugins.card_game'] }) });
    render(<WithQuery><RouterProvider router={router} /><ToastHost /></WithQuery>);
    await pass(0);
  }

  it('is off until the card table is installed, then on', async () => {
    await page();
    await click(await within(await screen.findByRole('complementary')).findByRole('button', { name: '开启' }));
    expect(screen.getByRole('dialog', { name: '先下载牌桌素材？' }).textContent).toContain('100 MB');
    await go();
    await pass();
    expect(screen.getByRole('complementary').textContent).toContain('42%');
    job('done');
    await pass();
    expect(sent).toEqual([['install', 'props.cardtable'], ['save', { 'plugins.card_game': true }], ['restart']]);
  });

  it('stops the download from its details', async () => {
    await page();
    const panel = await screen.findByRole('complementary');
    await click(await within(panel).findByRole('button', { name: '开启' }));
    await go();
    await pass();
    await click(within(panel).getByRole('button', { name: '取消下载牌桌素材' }));
    expect(sent).toEqual([['install', 'props.cardtable'], ['cancel']]);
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

it('shows the shell\'s own downloads in their details with 取消, tells how each ended, and restarts nothing itself', async () => {
  stubMatchMedia();
  const fake = window.agenticComplex!;
  let tell: (installs: StartInstalls) => Promise<void> = async () => {};
  const { onRuntime } = fake.app;
  fake.app.onRuntime = (cb) => onRuntime((s: RuntimeSnapshot) => {
    const before = tell;
    tell = async (installs) => (await before(installs), act(async () => cb({ ...s, installs })));
    cb(s);
  });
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
  const at = (id: string, state: WireComponentJob['state'], reason: string | null = null): WireComponentJob => ({ id, version: '1.0.0', op: 'install', state, fraction: 0.42, reason });
  await tell({ 'props.cardtable': at('props.cardtable', 'downloading'), 'voice.gsv': at('voice.gsv', 'failed', 'sha256') });
  expect(await screen.findByText(/GPT-SoVITS 引擎.*校验不符/)).toBeTruthy();
  await act(async () => void (await router.navigate({ to: '/features', search: { still: '1', item: 'plugins.card_game' } as never })));
  const card = await screen.findByRole('complementary');
  expect(card.textContent).toContain('42%');
  expect(within(card).getByRole('button', { name: '取消下载牌桌素材' })).toBeTruthy();
  app.body = { ...app.body, jobs: [at('props.cardtable', 'done')], store: { installed: [{ id: 'props.cardtable', version: '1.0.0', bytes: 1, files: 1, platform: 'macos-arm64', broken: null }] } };
  await tell({ 'props.cardtable': at('props.cardtable', 'installing') });
  await pass(3000);
  app.used = [{ id: 'props.cardtable', version: '1.0.0', bytes: 1, source: 'store' }];
  await tell({});
  await pass(0);
  expect(card.textContent).not.toMatch(/42%|正在安装/);
  expect(screen.getByText(/牌桌素材.*已/)).toBeTruthy();
  expect(sent).toEqual([]);
});
