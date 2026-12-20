// C11 resolution, the config.json fields a packaged launch writes, the renderer's failure states and each child's
// preflight state.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Backoff, preflightFailure } from '../src/common/agentd.ts';
import { componentPlatform, rendererExit, rendererPreflight } from '../src/common/components.ts';
import { parseConfig } from '../src/common/config.ts';
import { type Composition, composedConfig, prepareComponents, resolveComponents, setComposition } from '../src/main/components.ts';
import { loadConfig } from '../src/main/config.ts';
import { readObject, writeObject } from '../src/main/ops/settings.ts';

const SHA = (c: string) => c.repeat(64);

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function temp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'components-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Spec {
  version?: string;
  sha?: string;
  entrypoints?: Record<string, string>;
  provides?: Record<string, string>;
  requires?: Record<string, string>;
  placed?: Record<string, string>;
}

function manifest(id: string, spec: Spec, tree = { sha256: spec.sha ?? SHA('a'), files: 0, bytes: 0 }, platform = 'macos-arm64'): string {
  return JSON.stringify({
    schema: 'endfield-component/v1', id, version: spec.version ?? '1.0.0', tree_sha256: tree.sha256, files: tree.files,
    bytes: tree.bytes, entrypoints: spec.entrypoints ?? {}, provides: spec.provides ?? {}, requires: spec.requires ?? {},
    platform, ...(spec.placed ? { placed: spec.placed } : {}),
  });
}

/** A portable app at `<root>/Agentic Complex.app` whose lock lists host, renderer, web-ui, runtime.python and agentd. */
function portableApp(root: string, skip: string[] = [], platform = 'macos-arm64') {
  const contents = join(root, 'Agentic Complex.app/Contents'), resources = join(contents, 'Resources');
  const bundle = join(resources, 'components');
  const specs: Record<string, Spec> = {
    host: { sha: SHA('c'), entrypoints: { executable: 'MacOS/AgenticComplex' }, placed: { 'MacOS/AgenticComplex': 'MacOS/AgenticComplex' },
      requires: { C6: '1' } },
    renderer: { sha: SHA('e'), entrypoints: { executable: 'MacOS/AgenticComplexMetalAvatar' },
      placed: { 'MacOS/AgenticComplexMetalAvatar': 'MacOS/AgenticComplexMetalAvatar' } },
    'web-ui': { sha: SHA('f') },
    'runtime.python': { version: '3.13.9', sha: SHA('d'), entrypoints: { python: 'bin/agentic-complex-python' } },
    agentd: { sha: SHA('a'), entrypoints: { launcher: 'agentd_launcher.py' }, provides: { C6: '1' },
      requires: { 'runtime.python': '3.13.9' } },
  };
  write(join(contents, 'MacOS/AgenticComplex'), '', 0o755);
  write(join(contents, 'MacOS/AgenticComplexMetalAvatar'), '', 0o755);
  write(join(bundle, 'web-ui/payload/ui/main.html'), '');
  write(join(bundle, 'runtime.python/payload/bin/agentic-complex-python'), '', 0o755);
  write(join(bundle, 'agentd/payload/agentd_launcher.py'), '');
  write(join(bundle, 'agentd/payload/agentd/server.py'), '');
  for (const [id, spec] of Object.entries(specs)) {
    if (!skip.includes(id)) write(join(bundle, id, 'component.json'), manifest(id, spec, undefined, platform));
  }
  const ref = (id: string) => ({ id, version: specs[id]!.version ?? '1.0.0', tree_sha256: specs[id]!.sha });
  const lock = { schema: 'endfield-composition/v1', edition: 'portable', platform, created_at: '2026-11-19T00:00:00Z',
    host: ref('host'), components: ['renderer', 'web-ui', 'runtime.python', 'agentd'].map((id) => ({ ...ref(id), placement: 'bundle' })) };
  write(join(resources, 'composition.lock.json'), JSON.stringify(lock));
  return { contents, resources, bundle, lock: join(resources, 'composition.lock.json'), support: join(root, 'support') };
}

test('a complete portable composition resolves every component and its entrypoints', (t) => {
  const app = portableApp(temp(t));
  const { components, failures } = resolveComponents(app.lock, app.bundle, 'macos-arm64');
  assert.deepEqual(failures, []);
  assert.deepEqual(components.map((c) => c.id), ['host', 'renderer', 'web-ui', 'runtime.python', 'agentd']);
  const renderer = components.find((c) => c.id === 'renderer')!;
  assert.equal(renderer.payload, app.contents);
  assert.equal(renderer.entrypoints.executable, join(app.contents, 'MacOS/AgenticComplexMetalAvatar'));
  assert.equal(components.find((c) => c.id === 'agentd')!.entrypoints.launcher, join(app.bundle, 'agentd/payload/agentd_launcher.py'));
});

test('prepare writes missing_components and empty paths into config.json, and the supervisor does not start agentd', (t) => {
  const app = portableApp(temp(t), ['agentd']);
  const configPath = join(app.support, 'config.json');
  write(configPath, JSON.stringify({ agentd_port: 48999, support_dir: app.support, mute: true,
    agentd_dir: '/old', python: '/old/python', characters: [{ id: 'aster', name: '示例甲', avatar_app: '/Old.app' }] }));
  const composition = prepareComponents({ resources: app.resources, platform: 'mac' });
  assert.deepEqual(composition.missing, { agentd: 'componentMissing' });
  // The supervisor checks a ready agentd's c6_contract against it.
  assert.deepEqual(composition.hostRequires, { C6: '1' });
  const writeComposition = (c: Composition) => {
    const config = readObject(configPath);
    setComposition(config, c);
    writeObject(configPath, config);
  };
  writeComposition(composition);
  const written = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(written.missing_components, { agentd: 'componentMissing' });
  assert.equal(written.agentd_dir, '');
  assert.equal(written.agentd_launcher, '');
  assert.equal(written.python, join(app.bundle, 'runtime.python/payload/bin/agentic-complex-python'));
  assert.equal(written.avatar_executable, join(app.contents, 'MacOS/AgenticComplexMetalAvatar'));
  assert.equal(written.mute, true);
  const config = loadConfig(configPath);
  assert.deepEqual(preflightFailure(config), { kind: 'failed', reason: '缺少 agentd 组件' });
  assert.equal(rendererPreflight(config), null);

  const whole = portableApp(join(app.support, '..', 'whole'));
  writeComposition(prepareComponents({ resources: whole.resources, platform: 'mac' }));
  assert.equal('missing_components' in JSON.parse(readFileSync(configPath, 'utf8')), false);
});

const baseConfig = (extra: Record<string, unknown>) => parseConfig(JSON.stringify({
  agentd_dir: '/a', python: '/p', agentd_port: 48999, support_dir: '/s', characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], ...extra,
}), { supportDir: '/s', agentdStateDir: '/st', catalog: () => null, platform: 'mac' });

/** `portableApp` plus a `voice.gsv` component whose payload has the gsv.cpp server and the text sidecar. */
function voiceApp(root: string, platform: 'mac' | 'windows') {
  const lockPlatform = componentPlatform(platform), server = platform === 'windows' ? 'bin/gsv_server.exe' : 'bin/gsv_server';
  const app = portableApp(root, [], lockPlatform);
  const lock = JSON.parse(readFileSync(app.lock, 'utf8'));
  lock.components.push({ id: 'voice.gsv', version: '1.0.0', tree_sha256: SHA('7'), placement: 'bundle' });
  write(app.lock, JSON.stringify(lock));
  write(join(app.bundle, 'voice.gsv/component.json'), manifest('voice.gsv', { sha: SHA('7'),
    entrypoints: { server, sidecar: 'text-frontend/tools/text_sidecar.py' }, requires: { 'runtime.python': '3.13.9' } }, undefined, lockPlatform));
  write(join(app.bundle, 'voice.gsv/payload', server), '', 0o755);
  write(join(app.bundle, 'voice.gsv/payload/text-frontend/tools/text_sidecar.py'), '');
  return { ...app, server: join(app.bundle, 'voice.gsv/payload', server),
    sidecar: join(app.bundle, 'voice.gsv/payload/text-frontend/tools/text_sidecar.py') };
}

test('voice.gsv gives gsv_server and gsv_sidecar_script; absent or broken, both are empty and agentd still starts', (t) => {
  const root = temp(t);
  for (const platform of ['mac', 'windows'] as const) {
    const app = voiceApp(join(root, platform), platform);
    const composition = prepareComponents({ resources: app.resources, platform });
    assert.deepEqual(composition.missing, {}, platform);
    assert.deepEqual([composition.gsvServer, composition.gsvSidecar], [app.server, app.sidecar], platform);
    const written: Record<string, unknown> = {};
    setComposition(written, composition);
    assert.deepEqual([written.gsv_server, written.gsv_sidecar_script], [app.server, app.sidecar], platform);
  }

  const without = prepareComponents({ resources: portableApp(join(root, 'without')).resources, platform: 'mac' });
  assert.deepEqual([without.missing, without.gsvServer, without.gsvSidecar], [{}, null, null]);
  const written: Record<string, unknown> = {};
  setComposition(written, without);
  assert.deepEqual(['gsv_server' in written, 'gsv_sidecar_script' in written, 'missing_components' in written], [false, false, false]);

  const broken = voiceApp(join(root, 'broken'), 'mac');
  rmSync(broken.sidecar);
  const composition = prepareComponents({ resources: broken.resources, platform: 'mac' });
  assert.deepEqual([composition.missing, composition.gsvServer, composition.gsvSidecar], [{ 'voice.gsv': 'entrypointMissing' }, null, null]);
  setComposition(written, composition);
  assert.equal(preflightFailure(baseConfig(written)), null);
});

/** `portableApp` plus a `voice.breeze` component whose payload has breeze-server. */
function breezeApp(root: string, platform: 'mac' | 'windows') {
  const lockPlatform = componentPlatform(platform), server = platform === 'windows' ? 'bin/breeze-server.exe' : 'bin/breeze-server';
  const app = portableApp(root, [], lockPlatform);
  const lock = JSON.parse(readFileSync(app.lock, 'utf8'));
  lock.components.push({ id: 'voice.breeze', version: '1.0.0', tree_sha256: SHA('6'), placement: 'bundle' });
  write(app.lock, JSON.stringify(lock));
  write(join(app.bundle, 'voice.breeze/component.json'), manifest('voice.breeze', { sha: SHA('6'), entrypoints: { server } }, undefined,
    lockPlatform));
  write(join(app.bundle, 'voice.breeze/payload', server), '', 0o755);
  return { ...app, server: join(app.bundle, 'voice.breeze/payload', server) };
}

test('voice.breeze gives breeze_server; absent or broken, it is empty and agentd still starts', (t) => {
  const root = temp(t);
  for (const platform of ['mac', 'windows'] as const) {
    const app = breezeApp(join(root, platform), platform);
    const composition = prepareComponents({ resources: app.resources, platform });
    assert.deepEqual([composition.missing, composition.breezeServer], [{}, app.server], platform);
    const written: Record<string, unknown> = {};
    setComposition(written, composition);
    assert.equal(written.breeze_server, app.server, platform);
    assert.equal(composedConfig(baseConfig({}), composition).breezeServer, app.server, platform);
  }

  const without = prepareComponents({ resources: portableApp(join(root, 'without')).resources, platform: 'mac' });
  assert.deepEqual([without.missing, without.breezeServer], [{}, null]);
  const written: Record<string, unknown> = { breeze_server: '/old/breeze-server' };
  setComposition(written, without);
  assert.deepEqual(['breeze_server' in written, 'missing_components' in written], [false, false]);
  assert.equal(composedConfig(baseConfig({ breeze_server: '/old/breeze-server' }), without).breezeServer, '');

  const broken = breezeApp(join(root, 'broken'), 'mac');
  rmSync(broken.server);
  const composition = prepareComponents({ resources: broken.resources, platform: 'mac' });
  assert.deepEqual([composition.missing, composition.breezeServer], [{ 'voice.breeze': 'entrypointMissing' }, null]);
  setComposition(written, composition);
  assert.equal('breeze_server' in written, false);
  assert.equal(preflightFailure(baseConfig(written)), null);
});

test('an installed voice.breeze in the store stands in for the bundled one: its server goes to agentd and it is listed as store', (t) => {
  const root = temp(t), app = breezeApp(join(root, 'app'), 'mac'), store = join(root, 'components');
  const payload = storeCopy(store, 'voice.breeze', '1.1.0', { entrypoints: { server: 'bin/breeze-server' }, files: ['bin/breeze-server'] });
  const lines: string[] = [];
  const composition = prepareComponents({ resources: app.resources, platform: 'mac', store, log: (line) => lines.push(line) });
  assert.deepEqual([composition.breezeServer, composition.missing, lines], [join(payload, 'bin/breeze-server'), {}, []]);
  assert.deepEqual(composition.inUse.at(-1), { id: 'voice.breeze', version: '1.1.0', bytes: 4096, source: 'store' });
});

/** A store copy of `id` at `version` (agentd's components/store.py layout) named in `installed.json` with `more`. */
function storeCopy(store: string, id: string, version: string, spec: Spec & { files?: string[]; platform?: string; manifestId?: string },
  more: Record<string, string> = {}): string {
  const dir = join(store, id, version);
  write(join(dir, 'component.json'), manifest(spec.manifestId ?? id, { ...spec, version: spec.version ?? version },
    { sha256: SHA('5'), files: (spec.files ?? []).length, bytes: 4096 }, spec.platform));
  for (const file of spec.files ?? []) write(join(dir, 'payload', file), '', 0o755);
  write(join(store, 'installed.json'), JSON.stringify({ [id]: version, ...more }));
  return join(dir, 'payload');
}

const GSV_ENTRYPOINTS = { server: 'bin/gsv_server', sidecar: 'text-frontend/tools/text_sidecar.py' };
const GSV_FILES = Object.values(GSV_ENTRYPOINTS);

test('a store copy that does not hold falls back to the bundled one, with one log line naming why', (t) => {
  const root = temp(t);
  const cases: [string, (store: string) => void, string][] = [
    ['no manifest', (store) => write(join(store, 'installed.json'), JSON.stringify({ 'voice.gsv': '1.1.0' })), 'componentMissing'],
    ['another id', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: GSV_FILES, manifestId: 'voice.other' }),
      'manifestMismatch'],
    ['another version', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: GSV_FILES, version: '1.2.0' }),
      'manifestMismatch'],
    ['another platform', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: GSV_FILES, platform: 'windows-x64' }),
      'manifestMismatch'],
    ['an entrypoint gone', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: ['bin/gsv_server'] }),
      'entrypointMissing'],
    ['requires unmet', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: GSV_FILES,
      requires: { 'runtime.python': '3.14.0' } }), 'requirementUnmet'],
    ['the host unmet', (store) => storeCopy(store, 'voice.gsv', '1.1.0', { entrypoints: GSV_ENTRYPOINTS, files: GSV_FILES,
      provides: {} }), 'requirementUnmet'],
  ];
  for (const [name, make, reason] of cases) {
    const app = voiceApp(join(root, name), 'mac'), store = join(root, name, 'components');
    if (name === 'the host unmet') {
      // The host needs the bundled copy's interface, which this store copy lacks.
      write(join(app.bundle, 'voice.gsv/component.json'), manifest('voice.gsv', { sha: SHA('7'), entrypoints: GSV_ENTRYPOINTS,
        provides: { TTS: '1' } }));
      write(join(app.bundle, 'host/component.json'), manifest('host', { sha: SHA('c'), entrypoints: { executable: 'MacOS/AgenticComplex' },
        placed: { 'MacOS/AgenticComplex': 'MacOS/AgenticComplex' }, requires: { C6: '1', TTS: '1' } }));
    }
    make(store);
    const lines: string[] = [];
    const composition = prepareComponents({ resources: app.resources, platform: 'mac', store, log: (line) => lines.push(line) });
    assert.deepEqual([composition.gsvServer, composition.gsvSidecar, composition.missing], [app.server, app.sidecar, {}], name);
    assert.deepEqual(composition.inUse.find((c) => c.id === 'voice.gsv')!.source, 'bundle', name);
    assert.deepEqual(lines, [`component voice.gsv 1.1.0 in ${store} not used: ${reason}`], name);
  }
});

test('the renderer: a missing component or library fails it, exit 78, 69 and 71 fail it without a restart', () => {
  assert.deepEqual(rendererPreflight(baseConfig({ missing_components: { renderer: 'componentMissing' } })),
    { kind: 'failed', reason: '缺少 renderer 组件' });
  assert.deepEqual(rendererPreflight(baseConfig({ character_library_missing: ['agentd', 'characters.aster'] })),
    { kind: 'failed', reason: '未找到角色库：缺少 agentd characters.aster 组件' });
  assert.equal(rendererPreflight(baseConfig({ missing_components: { agentd: 'componentMissing' } })), null);
  const backoff = new Backoff(() => 0);
  // Without the renderer's own code, the exit status's generic one and the table's reason.
  assert.deepEqual(rendererExit(78, null, backoff), { kind: 'failed', reason: '角色渲染程序没能载入这个角色', code: 'load_failed' });
  assert.deepEqual(rendererExit(69, null, backoff), { kind: 'failed', reason: '这台电脑的显卡现在无法运行角色渲染', code: 'gpu_unavailable' });
  assert.deepEqual(rendererExit(71, null, backoff), { kind: 'failed', reason: '这台电脑的显卡现在无法运行角色渲染', code: 'gpu_unavailable' });
  assert.deepEqual(rendererExit(1, null, backoff), { kind: 'backoff', seconds: 1, code: 'host_exit' });
  assert.deepEqual(rendererExit(null, 'SIGKILL', backoff), { kind: 'backoff', seconds: 2, code: 'host_exit' });
  // Its own code; an unknown one keeps the generic reason; a detail alone keeps the generic code.
  assert.deepEqual(rendererExit(78, null, backoff, { code: 'pack_rejected', detail: 'abi 3 != 4' }),
    { kind: 'failed', reason: '角色包没有通过角色渲染程序的检查', code: 'pack_rejected', detail: 'abi 3 != 4' });
  assert.deepEqual(rendererExit(78, null, backoff, { code: 'new_code' }), { kind: 'failed', reason: '角色渲染程序没能载入这个角色', code: 'new_code' });
  assert.deepEqual(rendererExit(78, null, backoff, { detail: 'Invalid(reason: "x")' }),
    { kind: 'failed', reason: '角色渲染程序没能载入这个角色', code: 'load_failed', detail: 'Invalid(reason: "x")' });
});
