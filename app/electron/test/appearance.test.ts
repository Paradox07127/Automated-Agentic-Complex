// 设置 › 显示 › 外观: its config.json rows, and the shell putting them on the main window (theme, glass, page, zoom).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appearanceOf, applyAppearance } from '../src/common/appearance.ts';
import { handle } from '../src/common/bridge.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { current } from '../src/common/settings.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

test('the appearance of the saved rows: no glass where the system allows none (降低透明度, old Windows)', () => {
  const values = current({ app_theme: 'dark', window_glass_alpha: 35, reduce_motion: 'on', ui_zoom: 125 }, null, 'mac').values;
  assert.deepEqual(appearanceOf(values, true), { theme: 'dark', glass: true, glassAlpha: 35, reduceMotion: true, zoom: 1.25 });
  assert.equal(appearanceOf(values, false).glass, false);
  assert.equal(appearanceOf(current({ window_background: 'opaque' }, null, 'mac').values, true).glass, false);
  assert.deepEqual(appearanceOf(current({}, null, 'mac').values, true), { theme: 'system', glass: true, glassAlpha: 55, reduceMotion: false, zoom: 1 });
});

test('the theme is set only when it changes (setting it fires nativeTheme updated, which applies again)', () => {
  let sets = 0;
  let source: 'system' | 'light' | 'dark' = 'dark';
  const theme = { get themeSource() { return source; }, set themeSource(v) { sets += 1; source = v; } };
  applyAppearance({ theme: 'dark', glass: false, glassAlpha: 55, reduceMotion: false, zoom: 1 }, 'mac', { theme, window: null });
  assert.equal(sets, 0);
  applyAppearance({ theme: 'light', glass: false, glassAlpha: 55, reduceMotion: false, zoom: 1 }, 'mac', { theme, window: null });
  assert.equal(sets, 1);
});

test('settings.save of an 外观 row asks the shell to apply the appearance; the read reports a system without glass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'appearance-'));
  try {
    writeFileSync(join(dir, 'config.json'), '{}');
    let applied = 0;
    const ctx: OpsContext = {
      feedSource: null, components: () => [], processHistory: new ProcessHistory(),
      surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null,
      store: null, diag: null, supervisor: null, library: null, confirm: async () => true, platform: 'windows', glassSupported: false,
      shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
      clipboard: { writeText: () => {} },
      dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
      app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
      saved: { fps: () => {}, hotkey: () => {}, appearance: () => { applied += 1; } },
    };
    const ops = registry(ctx), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    assert.deepEqual(await call('settings.save', { appTheme: 'dark', uiZoom: 125 }), { ok: true, value: { restart: 'none', notApplied: [] } });
    assert.equal(applied, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { app_theme: 'dark', ui_zoom: 125 });
    const read = await call('settings.read');
    assert.ok(read.ok);
    assert.equal((read.value as { saved: Record<string, unknown> }).saved.winBg, 'opaque');
    const rows = await call('settings.schema');
    assert.ok(rows.ok);
    assert.equal((rows.value as { id: string; default: unknown }[]).find((r) => r.id === 'winBg')?.default, 'opaque');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
