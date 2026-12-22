import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { boot, handle, type Reply } from '../src/common/bridge.ts';
import { installBridge, type Push } from '../src/common/shim.ts';
import { ORIGIN } from '../src/common/ui.ts';

type Calls = Array<[string, unknown[]]>;
const g = globalThis as unknown as { window: Record<string, any> };

/** Installs the shim the way the preload does: from its source text, so it may use nothing from its module. */
function install(surface: 'main' | 'stack' = 'main', answer?: Reply): { calls: Calls; push: () => Push } {
  g.window = {};
  const calls: Calls = [];
  let push: Push | undefined;
  const fromSource = new Function('return (' + installBridge.toString() + ')')() as typeof installBridge;
  fromSource(boot(surface, 'mac', null, [], false, 'zh-Hans', false), async (op, args) => {
    calls.push([op, args]);
    return answer ?? handle(surface, { mainFrame: true, origin: ORIGIN }, { op, args }, new Map());
  }, (p) => { push = p; });
  return { calls, push: () => push! };
}

beforeEach(() => { delete (g as { window?: unknown }).window; });

test('an op outside the surface goes to the main process and comes back op_not_allowed', async () => {
  install('stack');
  await assert.rejects(g.window.agenticComplex.settings.read(), { code: 'op_not_allowed', detail: 'settings.read' });
});

test('a push reaches an accepted subscription until it unsubscribes', async () => {
  const { calls, push } = install('main', { ok: true, value: null });
  const seen: unknown[] = [];
  const unsubscribe = g.window.agenticComplex.avatar.onState((s: unknown) => seen.push(s));
  await new Promise((r) => setTimeout(r, 0));
  push()(1, 'avatar.onState', 'event', { event: 'state', id: null, data: '{"running":true}' });
  push()(1, 'feed', 'event', { event: 'x', id: null, data: '{}' });
  assert.deepEqual(seen, [{ running: true }]);
  unsubscribe();
  assert.deepEqual(calls.at(-1), ['events.unsubscribe', [1]]);
  push()(1, 'avatar.onState', 'event', { event: 'state', id: null, data: '{"running":false}' });
  assert.equal(seen.length, 1);
});

test('only the main document receives local file channels', () => {
  for (const surface of ['stack', 'onboarding'] as const) {
    g.window = {};
    installBridge(boot(surface, 'mac', null, [], false, 'zh-Hans', false), async () => ({ ok: true, value: null }), () => {},
      { adopt: async () => [], paste: async () => [], release: async () => {} });
    assert.equal(g.window.agenticComplex.files.adoptDropped, undefined);
    assert.equal(g.window.agenticComplex.files.adoptPasted, undefined);
  }
});
