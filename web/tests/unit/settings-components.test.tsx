import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { componentsBody, componentsInUse } from '../../src/mock/components';
import { demoNative } from '../../src/mock/settings';
import { ComponentsSection, MocapServiceLine, useComponents } from '../../src/pages/settings/groups/Components';
import type { Native } from '../../src/pages/settings/native';
import { SettingsHost } from './settingsHarness';

let native: Native;

/** 组件 and the mocap service's row, on one read. */
function Page() {
  const c = useComponents();
  return (
    <>
      <ComponentsSection c={c} />
      <MocapServiceLine c={c} />
    </>
  );
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const row = (title: string) => screen.getByRole('group', { name: title });

/** The card table is not in the app: `stored` in agentd's store, the index with `entries` of [version, installable, needs_app]. */
function cardTable(stored: string | null, entries: [string, boolean, boolean][]) {
  const body = componentsBody(), table = body.available.find((e) => e.id === 'props.cardtable')!;
  body.available = entries.map(([version, installable, needs_app]) => ({ ...table, version, installable, needs_app }));
  if (stored !== null) body.store.installed = [{ id: table.id, version: stored, bytes: 1, files: 1, platform: 'macos-arm64', broken: null }];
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

  it('安装动捕组件 downloads only after its size, place and licence were shown and agreed to', async () => {
    const { install } = await draw();
    const ask = async () => {
      await act(async () => void fireEvent.click(within(row('动捕组件')).getByRole('button', { name: '安装动捕组件' })));
      return screen.getByRole('dialog', { name: '安装动捕组件？' });
    };
    const first = await ask();
    expect(first.textContent).toContain('227 MB');
    expect(first.textContent).toContain('504 MB');
    expect(first.textContent).toContain('非商业');
    await act(async () => void fireEvent.click(within(first).getByRole('button', { name: '取消' })));
    expect(install).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(await ask()).getByRole('button', { name: '下载并安装' })));
    expect(install.mock.calls).toEqual([['service.mocap', {}]]);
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

  it('刷新 stays while the list is not published and an installed component no longer fits', async () => {
    for (const [stored, there] of [['1.0.0', true], [null, false]] as const) {
      const app = cardTable(stored, []);
      Object.assign(app.body.index, { state: 'failed', reason: 'unpublished' });
      await draw(app);
      // One is the mocap service's.
      expect(screen.getAllByRole('button', { name: '刷新' })).toHaveLength(there ? 2 : 1);
      expect(screen.queryByText('还没有适合这台电脑的版本') !== null).toBe(there);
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
