import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { componentsBody, componentsInUse } from '../../src/mock/components';
import { demoNative } from '../../src/mock/settings';
import { ComponentsSection, readServiceSetup, ServiceComponentLine, useComponents } from '../../src/pages/settings/groups/Components';
import type { Native } from '../../src/pages/settings/native';
import { SettingsHost } from './settingsHarness';

let native: Native;

/** 组件 and the rows of the services' components, on one read. */
function Page() {
  const c = useComponents();
  return (
    <>
      <ComponentsSection c={c} />
      <ServiceComponentLine c={c} id="motion" />
      <ServiceComponentLine c={c} id="mocap" />
    </>
  );
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const row = (title: string) => screen.getByRole('group', { name: title });

/** The card table is not in the app: `stored` in agentd's store, the index with `entries` of [version, installable, needs_app]. */
function cardTable(stored: string | null, entries: [string, boolean, boolean][]) {
  const body = componentsBody(), table = body.available.find((e) => e.id === 'props.cardtable')!;
  body.available = entries.map(([version, installable, needs_app]) => ({ ...table, version, installable, needs_app }));
  if (stored !== null) body.store.installed = [{ id: table.id, version: stored, bytes: 1, platform: 'macos-arm64', broken: null }];
  return { used: componentsInUse().filter((c) => c.id !== table.id), body };
}

async function draw(app?: ReturnType<typeof cardTable>) {
  const routes = app && [{ method: 'GET' as const, path: '/components', handler: () => ({ status: 200, body: app.body }) }];
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  if (app) window.agenticComplex.components.list = async () => app.used;
  const install = vi.spyOn(window.agenticComplex.components, 'install');
  render(<SettingsHost native={native}><Page /></SettingsHost>);
  await settle();
  return { install };
}

describe('settings › 服务 › 组件', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    native = await demoNative();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.agenticComplex;
  });

  it.each([
    ['动捕组件', 'service.mocap', ['228 MB', '546 MB', '非商业']],
    ['动作组件', 'service.motion', ['1.2 GB', '2.0 GB', '本应用的文件夹', 'Apple 芯片', 'ARDY', '仅限非商业用途']],
  ])('安装%s downloads only after its size, needs, place and licence were shown and agreed to', async (title, id, told) => {
    const { install } = await draw();
    const ask = async () => {
      await act(async () => void fireEvent.click(within(row(title)).getByRole('button', { name: `安装${title}` })));
      return screen.getByRole('dialog', { name: `安装${title}？` });
    };
    const first = await ask();
    for (const text of told) expect(first.textContent).toContain(text);
    await act(async () => void fireEvent.click(within(first).getByRole('button', { name: '取消' })));
    expect(install).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(await ask()).getByRole('button', { name: '下载并安装' })));
    expect(install.mock.calls).toEqual([[id, {}]]);
  });

  it('更新 shows the shell\'s download with 取消, which says so and offers 更新 again', async () => {
    await draw();
    const table = row('牌桌素材');
    await act(async () => void fireEvent.click(within(table).getByRole('button', { name: '更新牌桌素材' })));
    await settle();
    await act(async () => void fireEvent.click(within(table).getByRole('button', { name: '取消下载牌桌素材' })));
    await settle();
    expect(screen.getByText('已取消下载牌桌素材，没有改动')).toBeTruthy();
    expect(within(table).getByRole('button', { name: '更新牌桌素材' })).toBeTruthy();
  });

  it('an installed component this app no longer runs with needs an update, one key away', async () => {
    const { install } = await draw(cardTable('1.0.0', [['1.0.0', false, true], ['1.1.0', true, false], ['2.0.0', false, true]]));
    expect(row('牌桌素材').textContent).toContain('已装的版本和现在的应用不合用，需要更新');
    await act(async () => void fireEvent.click(within(row('牌桌素材')).getByRole('button', { name: '更新牌桌素材' })));
    expect(install.mock.calls).toEqual([['props.cardtable', {}]]);
  });

  it('can reinstall a missing service without first removing its record', async () => {
    const app = cardTable(null, []);
    const motion = componentsBody().available.find((e) => e.id === 'service.motion')!;
    app.body.available = [motion];
    app.body.store.installed = [{ id: motion.id, version: motion.version, bytes: null, platform: null, broken: 'missing' }];
    const { install } = await draw(app);
    const component = row('动作组件');
    expect(component.textContent).toContain('已损坏');
    expect(within(component).getByRole('button', { name: '移除动作组件' })).toBeTruthy();
    await act(async () => void fireEvent.click(within(component).getByRole('button', { name: '安装动作组件' })));
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '下载并安装' })));
    expect(install.mock.calls).toEqual([[motion.id, {}]]);
  });

  it('distinguishes a broken download from the working copy in the app', async () => {
    const app = cardTable('1.1.0', [['1.1.0', true, false]]);
    app.used = componentsInUse();
    app.body.store.installed[0]!.broken = 'manifest';
    await draw(app);
    const table = row('牌桌素材');
    expect(table.textContent).toContain('正在使用应用自带的版本');
    expect(within(table).getByRole('button', { name: '移除牌桌素材' })).toBeTruthy();
    expect(within(table).queryByRole('button', { name: '安装牌桌素材' })).toBeNull();
  });

  it('a service\'s component this app no longer runs with says so on its row, with its update or that there is none', async () => {
    const app = cardTable(null, []), motion = componentsBody().available.find((e) => e.id === 'service.motion')!, old = { ...motion, version: '1.1' };
    app.body.store.installed = [{ id: motion.id, version: '1.1', bytes: 1, platform: 'macos-arm64', broken: null }];
    app.body.available = [old, motion];
    await draw(app);
    expect(row('动作组件').textContent).toContain('已装的版本和现在的应用不合用，需要更新');
    expect(within(row('动作组件')).getByRole('button', { name: '更新动作组件' })).toBeTruthy();
    cleanup();
    app.body.available = [old];
    await draw(app);
    expect(row('动作组件').textContent).toContain('没有适合这个版本应用的下载');
    expect(within(row('动作组件')).queryByRole('button', { name: /^(安装|更新)/ })).toBeNull();
  });

  it('a component only another version of the app runs with says so and offers nothing', async () => {
    for (const stored of [null, '1.0.0']) {
      await draw(cardTable(stored, [['2.0.0', false, true]]));
      expect(row('牌桌素材').textContent).toContain('没有适合这个版本应用的下载');
      expect(within(row('牌桌素材')).queryByRole('button', { name: /^(安装|更新)/ })).toBeNull();
      cleanup();
    }
  });

  it('a withdrawn component gives its own reason, also beside a version for another app', async () => {
    const app = cardTable('1.0.0', [['1.0.0', false, false], ['2.0.0', false, true]]);
    app.body.available[0]!.revoked = '素材有误';
    await draw(app);
    expect(row('牌桌素材').textContent).toContain('已撤下：素材有误');
  });

  it('ignores service versions and withdrawals on other platforms, keeping a working local copy', async () => {
    const app = cardTable(null, []);
    const mocap = componentsBody().available.find((e) => e.id === 'service.mocap')!;
    const other = { ...mocap, platform: 'windows-x64', installable: false };
    app.body.available = [other, { ...other, id: 'service.motion', revoked: '仅限其他系统' }];
    app.body.store.installed = [{ id: 'service.motion', version: '1.2', bytes: 1, platform: 'macos-arm64', broken: null }];
    await draw(app);
    expect(await readServiceSetup('mocap')).toMatchObject({ off: true, unpublished: true });
    expect(within(row('动捕组件')).getByText('还没有适合这台电脑的版本')).toBeTruthy();
    expect(await readServiceSetup('motion')).toMatchObject({ off: false, unpublished: false });
    expect(row('动作组件').textContent).not.toContain('已撤下');
    expect(within(row('动作组件')).getByRole('button', { name: '移除动作组件' })).toBeTruthy();
    app.body.available.push(mocap);
    await act(async () => void fireEvent.click(within(row('动捕组件')).getByRole('button', { name: '刷新' })));
    await settle();
    expect(within(row('动捕组件')).getByRole('button', { name: '安装动捕组件' })).toBeTruthy();
  });

  it('刷新 stays while the list is not published and an installed component no longer fits', async () => {
    for (const [stored, there, motion] of [['1.0.0', true, null], [null, false, null], [null, true, '1.1']] as const) {
      const app = cardTable(stored, []);
      if (motion) app.body.store.installed.push({ id: 'service.motion', version: motion, bytes: 1, platform: 'macos-arm64', broken: null });
      Object.assign(app.body.index, { state: 'failed', reason: 'unpublished' });
      await draw(app);
      const catalog = within(screen.getByRole('region', { name: '组件' }));
      expect(catalog.queryByRole('button', { name: '刷新' }) !== null).toBe(there);
      for (const title of motion ? ['动捕组件'] : ['动作组件', '动捕组件']) {
        const service = within(row(title));
        expect(service.getByText('还没有适合这台电脑的版本')).toBeTruthy();
        expect(service.getByRole('button', { name: '刷新' })).toBeTruthy();
      }
      cleanup();
    }
  });

  it('Pi reads as its own version, without the number of the app\'s bundle of it', async () => {
    const app = cardTable(null, []);
    app.used = app.used.map((c) => (c.id === 'harness.pi' ? { ...c, version: '1.10.0.2874512345' } : c));
    await draw(app);
    expect(screen.getByText('1.10.0')).toBeTruthy();
  });
});
