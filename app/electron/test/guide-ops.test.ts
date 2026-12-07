// `guide.*` keep the seen page tours as config.json's `guide_seen`; 重新运行首次设置 empties it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle, type Surface } from '../src/common/bridge.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';

const page0 = { mainFrame: true, origin: ORIGIN };

function context(dir: string, extra: Partial<OpsContext> = {}): OpsContext {
  return {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null,
    store: null, diag: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => '/picked/file', pickFolder: async () => '/picked', pickPackage: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
    ...extra,
  };
}

const call = (ctx: OpsContext, op: string, args: unknown[] = [], surface: Surface = 'main') =>
  handle(surface, page0, { op, args }, registry(ctx), new PageSession(() => {}));

const config = (dir: string) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;

function withDir(run: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guide-ops-'));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('guide.mark adds a tour to guide_seen once and keeps the other keys; guide.state reads it back', withDir(async (dir) => {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ onboarding_done: true, mute: true }));
  const ctx = context(dir);
  assert.deepEqual(await call(ctx, 'guide.state'), { ok: true, value: { seen: [] } });
  assert.deepEqual(await call(ctx, 'guide.mark', ['home']), { ok: true, value: { seen: ['home'] } });
  assert.deepEqual(await call(ctx, 'guide.mark', ['chat']), { ok: true, value: { seen: ['home', 'chat'] } });
  assert.deepEqual(await call(ctx, 'guide.mark', ['home']), { ok: true, value: { seen: ['home', 'chat'] } });
  assert.deepEqual(config(dir), { onboarding_done: true, mute: true, guide_seen: ['home', 'chat'] });
  assert.deepEqual(await call(ctx, 'guide.state'), { ok: true, value: { seen: ['home', 'chat'] } });
  assert.deepEqual(await call(ctx, 'guide.mark', ['']), { ok: false, error: { code: 'invalid_args', detail: 'guide id' } });
  assert.deepEqual(await call(ctx, 'guide.mark', [3]), { ok: false, error: { code: 'invalid_args', detail: 'guide id' } });
}));

test('guide.reset empties guide_seen; a hand-edited list keeps only its names', withDir(async (dir) => {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ onboarding_done: true, guide_seen: ['home', 7, 'memory'] }));
  const ctx = context(dir);
  assert.deepEqual(await call(ctx, 'guide.state'), { ok: true, value: { seen: ['home', 'memory'] } });
  assert.deepEqual(await call(ctx, 'guide.reset'), { ok: true, value: { seen: [] } });
  assert.deepEqual(config(dir), { onboarding_done: true, guide_seen: [] });
}));

test('guide ops answer only the main window', withDir(async (dir) => {
  for (const surface of ['stack', 'onboarding'] as const) {
    assert.deepEqual(await call(context(dir, { surface }), 'guide.state', [], surface), { ok: false, error: { code: 'op_not_allowed', detail: 'guide.state' } });
  }
}));

test('重新运行首次设置 (open_onboarding) empties guide_seen before it opens the guide', withDir(async (dir) => {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ onboarding_done: true, guide_seen: ['home', 'chat'] }));
  let seenAtOpen: unknown = null;
  const ctx = context(dir, { openOnboarding: () => { seenAtOpen = config(dir).guide_seen; } });
  assert.deepEqual(await call(ctx, 'app.action', ['open_onboarding']), { ok: true, value: null });
  assert.deepEqual(seenAtOpen, []);
  assert.deepEqual(config(dir), { onboarding_done: true, guide_seen: [] });
  assert.deepEqual(await call(ctx, 'guide.state'), { ok: true, value: { seen: [] } });
}));
