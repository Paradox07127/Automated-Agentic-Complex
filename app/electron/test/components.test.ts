// What a packaged launch starts: the app's own parts, the component store's copies, and what a part that is gone does.
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Backoff, rendererExit } from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';
import { compose } from '../src/main/components.ts';
import { RendererSupervisor } from '../src/main/renderer/supervisor.ts';
import { packagedApp, temp } from './packaged-app.ts';
import { until } from './wait.ts';

const ENTRYPOINTS = { 'voice.gsv': { server: 'bin/gsv_server', sidecar: 'text-frontend/tools/text_sidecar.py' }, 'voice.breeze': { server: 'bin/breeze-server' },
  'harness.pi': { node: 'node/bin/node' }, 'props.cardtable': { package: 'cardtable.acchar' } };
type Id = keyof typeof ENTRYPOINTS;

/** The component `id` at `dir` with its files; its payload. */
function component(dir: string, id: Id, version: string, over: Record<string, unknown> = {}): string {
  for (const file of Object.values(ENTRYPOINTS[id])) {
    mkdirSync(dirname(join(dir, 'payload', file)), { recursive: true });
    writeFileSync(join(dir, 'payload', file), '');
  }
  writeFileSync(join(dir, 'component.json'), JSON.stringify({ id, version, bytes: 4096, platform: 'macos-arm64', entrypoints: ENTRYPOINTS[id], ...over }));
  return join(dir, 'payload');
}

/** A store copy of `id`, as agentd's components/store.py lays it out; its payload. */
function storeCopy(store: string, id: Id, version = '1.1.0', over?: Record<string, unknown>): string {
  const payload = component(join(store, id, version), id, version, over);
  writeFileSync(join(store, 'installed.json'), JSON.stringify({ [id]: version }));
  return payload;
}

const composed = (resources: string, store: string, log: (line: string) => void = () => {}) => compose({ resources, platform: 'mac', store, log });

test('an engine the app carries goes to agentd; without it, or with its program gone, agentd gets none and nothing else changes', (t) => {
  const app = packagedApp(temp(t)), dir = join(app.bundle, 'voice.breeze'), none = join(app.bundle, 'no-store');
  const without = composed(app.resources, none);
  assert.deepEqual([without.paths.breezeServer, without.paths.gsvServer, without.cardTable, without.inUse.map((c) => c.id)], ['', '', null, ['harness.pi']]);
  const server = join(component(dir, 'voice.breeze', '1.0.0'), ENTRYPOINTS['voice.breeze'].server);
  assert.deepEqual(composed(app.resources, none).paths, { ...without.paths, breezeServer: server });
  rmSync(server);
  assert.deepEqual(composed(app.resources, none), without);
});

test('a store copy is used without a bundled one or when it is newer, and one that does not hold leaves the bundled one in use and says so', (t) => {
  const root = temp(t), app = packagedApp(root), sidecar = ENTRYPOINTS['voice.gsv'].sidecar;
  const own = component(join(app.bundle, 'voice.gsv'), 'voice.gsv', '1.0.9');
  const cases: [string, string, Record<string, unknown>, string | null, boolean][] = [
    ['newer', '1.0.10', {}, null, true], ['older', '1.0.8', {}, null, false], ['the same', '1.0.9', {}, null, false],
    ['another id', '1.1.0', { id: 'voice.other' }, null, false], ['another platform', '1.1.0', { platform: 'windows-x64' }, null, false],
    ['another version', '1.1.0', { version: '1.2.0' }, null, false], ['a program gone', '1.1.0', {}, sidecar, false],
  ];
  for (const [name, version, over, gone, used] of cases) {
    const store = join(root, 'stores', name), payload = storeCopy(store, 'voice.gsv', version, over), lines: string[] = [];
    if (gone !== null) rmSync(join(payload, gone));
    const { paths, inUse } = composed(app.resources, store, (line) => lines.push(line));
    assert.equal(paths.gsvSidecarScript, join(used ? payload : own, sidecar), name);
    assert.deepEqual([inUse.at(-1), lines.length], [{ id: 'voice.gsv', version: used ? version : '1.0.9', bytes: 4096, source: used ? 'store' : 'bundle' }, used ? 0 : 1], name);
  }
  rmSync(join(app.bundle, 'voice.gsv'), { recursive: true });
  for (const [version, used] of [['0.1.5', 0], ['0.1.6', 1]] as const) {
    const store = join(root, 'needed', version), lines: string[] = [];
    storeCopy(store, 'voice.gsv', version);
    assert.equal(composed(app.resources, store, (line) => lines.push(line)).inUse.filter((c) => c.id === 'voice.gsv').length, used, lines.join());
  }
});

test('a store copy whose requires the app does not meet is not used, and the log names what is missing', (t) => {
  const root = temp(t), app = packagedApp(root), write = (id: string, doc: object) => {
    mkdirSync(join(app.bundle, id), { recursive: true });
    writeFileSync(join(app.bundle, id, 'component.json'), JSON.stringify({ id, version: '1', ...doc }));
  };
  write('runtime.python', { version: '3.12.9' });
  write('renderer', { provides: { 'endfield-cardtable': '1' } });
  for (const [requires, missing] of [[{}, null], [{ 'endfield-cardtable': '1', 'runtime.python': '3.12' }, null], [{ 'runtime.python': '3.12.9' }, null],
    [{ 'endfield-cardtable': '2' }, 'endfield-cardtable 2'], [{ 'runtime.python': '3.1' }, 'runtime.python 3.1'], [{ later: '1' }, 'later 1']] as const) {
    const name = JSON.stringify(requires), store = join(root, `table-${missing ?? name.length}`), lines: string[] = [];
    const payload = storeCopy(store, 'props.cardtable', '1.1.0', { requires });
    assert.equal(composed(app.resources, store, (line) => lines.push(line)).cardTable, missing === null ? join(payload, 'cardtable.acchar') : null, name);
    assert.deepEqual([lines.length, lines.join().includes(`it needs ${missing}, `)], missing === null ? [0, false] : [1, true], name);
  }
});

test('Pi runs only from the bundle made for the app\'s own runner: its own first, and no copy that does not say so', (t) => {
  const root = temp(t), app = packagedApp(root), bundle = (n: string) => ({ requires: { 'endfield-pi-runtime': n } });
  writeFileSync(join(app.bundle, 'agentd/component.json'), JSON.stringify({ id: 'agentd', version: '1', provides: { 'endfield-pi-runtime': '300' } }));
  component(join(app.bundle, 'harness.pi'), 'harness.pi', '1.10.0.300', bundle('300'));
  const source = (name: string, version: string, over = {}) => {
    const store = join(root, name, version);
    storeCopy(store, 'harness.pi', version, over);
    return composed(app.resources, store).inUse.find((c) => c.id === 'harness.pi')?.source;
  };
  const copies = [['1.10.0', {}], ['1.10.0.299', bundle('299')], ['1.10.0.301', bundle('301')], ['1.11.0.7', bundle('7')], ['1.10.0.300', bundle('300')]] as const;
  assert.deepEqual(copies.map(([version, over]) => source('beside', version, over)), copies.map(() => 'bundle'));
  rmSync(join(app.bundle, 'harness.pi'), { recursive: true });
  assert.deepEqual(copies.map(([version, over]) => source('alone', version, over)), [undefined, undefined, undefined, undefined, 'store']);
});

test('a renderer that is gone from the app fails with the path that was not found', async (t) => {
  const root = temp(t), app = packagedApp(root), { paths } = composed(app.resources, join(root, 'none'));
  const config = parseConfig(JSON.stringify({ agentd_port: 48999, support_dir: join(root, 's'), characters: [{ id: 'aster', name: '示例甲', avatar_app: '' }] }),
    { supportDir: root, agentdStateDir: root, catalog: () => null, platform: 'mac', paths });
  renameSync(paths.avatarExecutable!, join(root, 'moved'));
  const renderer = new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', captureDir: root,
    link: { listening: true, startFailure: null, path: '', on: () => () => {}, sendQuit: () => false, rendererFailed: () => {}, rendererStarted: () => {}, rendererStopped: () => {} } });
  renderer.start();
  try {
    assert.ok(await until(5, () => renderer.state.kind === 'failed'), JSON.stringify(renderer.state));
    assert.ok((renderer.state as { reason: string }).reason.includes(paths.avatarExecutable!));
  } finally {
    await renderer.stop();
  }
});

test('an exit of the renderer that a restart cannot help fails it at once', () => {
  const exit = (status: number, cause = {}) => {
    const state = rendererExit(status, null, new Backoff(() => 0), cause);
    return [state.kind, 'code' in state ? state.code : undefined];
  };
  for (const [status, code] of [[78, 'load_failed'], [69, 'gpu_unavailable'], [71, 'gpu_unavailable']] as const) {
    assert.deepEqual(exit(status), ['failed', code]);
    assert.deepEqual(exit(status, { code: 'pack_rejected' }), ['failed', 'pack_rejected']);
  }
  assert.equal(exit(1)[0], 'backoff');
});
