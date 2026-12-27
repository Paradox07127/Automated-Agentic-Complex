import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { boot, handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { installBridge, type Push } from '../src/common/shim.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/context.ts';

const g = globalThis as unknown as { window: Record<string, any> };

/** Installs the shim the way the preload does: from its source text, so it may use nothing from its module. */
function install(): () => Push {
  g.window = {};
  let push: Push | undefined;
  const fromSource = new Function('return (' + installBridge.toString() + ')')() as typeof installBridge;
  fromSource(boot('main', 'mac', { avatar: false, voice: false, control: false }, 'zh-Hans', false), async () => ({ ok: true, value: null }), (p) => { push = p; }, () => {});
  return () => push!;
}

beforeEach(() => { delete (g as { window?: unknown }).window; });

test('a push reaches an accepted subscription until it unsubscribes', async () => {
  const push = install();
  const seen: unknown[] = [];
  const unsubscribe = g.window.agenticComplex.app.onRuntime((s: unknown) => seen.push(s));
  await new Promise((r) => setTimeout(r, 0));
  push()(1, 'app.onRuntime', 'event', { event: 'runtime', id: null, data: '{"running":true}' });
  push()(1, 'feed', 'event', { event: 'x', id: null, data: '{}' });
  assert.deepEqual(seen, [{ running: true }]);
  unsubscribe();
  push()(1, 'app.onRuntime', 'event', { event: 'runtime', id: null, data: '{"running":false}' });
  assert.equal(seen.length, 1);
});

test('only the main document receives local file channels', () => {
  for (const surface of ['stack', 'onboarding'] as const) {
    g.window = {};
    installBridge(boot(surface, 'mac', { avatar: false, voice: false, control: false }, 'zh-Hans', false), async () => ({ ok: true, value: null }), () => {}, () => {},
      { adopt: async () => [], paste: async () => [], release: async () => {} });
    assert.equal(g.window.agenticComplex.files.adoptDropped, undefined);
    assert.equal(g.window.agenticComplex.files.adoptPasted, undefined);
  }
});

test('an argument the page leaves out reaches the op as left out, and an answer without a value comes back as null', async () => {
  const told: unknown[][] = [];
  const avatar = { hello: {}, controlAction: async (...a: unknown[]) => { told.push(a); } };
  const ops = new Map(Object.entries(avatarOps({ surface: 'main', avatar } as unknown as OpsContext)));
  g.window = {};
  installBridge(boot('main', 'mac', { avatar: true, voice: true, control: true }, 'zh-Hans', false), async (op, args) =>
    handle('main', { mainFrame: true, origin: ORIGIN }, structuredClone({ op, args }), ops, new PageSession(() => {})), () => {}, () => {});
  assert.equal(await g.window.agenticComplex.avatar.controlAction('pause', undefined), null);
  assert.deepEqual(told, [['pause', undefined]]);
});
