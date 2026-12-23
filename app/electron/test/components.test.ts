// What a packaged launch finds of its components and writes into config.json, and when a child does not start.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Backoff, preflightFailure } from '../src/common/agentd.ts';
import { componentPlatform, rendererExit, rendererPreflight } from '../src/common/components.ts';
import { parseConfig } from '../src/common/config.ts';
import { type Composition, composedConfig, prepareComponents, setComposition } from '../src/main/components.ts';
import { loadConfig } from '../src/main/config.ts';
import { configStore } from '../src/main/config-store.ts';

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
  entrypoints?: Record<string, string>;
  provides?: Record<string, string>;
  requires?: Record<string, string>;
  placed?: Record<string, string>;
}

function manifest(id: string, spec: Spec, platform = 'macos-arm64'): string {
  return JSON.stringify({
    schema: 'endfield-component/v1', id, version: spec.version ?? '1.0.0', files: 1, bytes: 4096, entrypoints: spec.entrypoints ?? {}, provides: spec.provides ?? {}, requires: spec.requires ?? {},
    platform, ...(spec.placed ? { placed: spec.placed } : {}),
  });
}

/** Prepares with an empty component store. */
const prepare = (resources: string, platform: 'mac' | 'windows' = 'mac') =>
  prepareComponents({ resources, platform, store: join(resources, 'no-store'), log: () => {} });

/** A portable app at `<root>/Agentic Complex.app` whose lock lists host, renderer, web-ui, runtime.python and agentd. */
function portableApp(root: string, skip: string[] = [], platform = 'macos-arm64') {
  const contents = join(root, 'Agentic Complex.app/Contents'), resources = join(contents, 'Resources');
  const bundle = join(resources, 'components');
  const specs: Record<string, Spec> = {
    host: { entrypoints: { executable: 'MacOS/AgenticComplex' }, placed: { 'MacOS/AgenticComplex': 'MacOS/AgenticComplex' },
      requires: { C6: '1' } },
    renderer: { entrypoints: { executable: 'MacOS/AgenticComplexMetalAvatar' },
      placed: { 'MacOS/AgenticComplexMetalAvatar': 'MacOS/AgenticComplexMetalAvatar' } },
    'web-ui': {},
    'runtime.python': { version: '3.13.9', entrypoints: { python: 'bin/agentic-complex-python' } },
    agentd: { entrypoints: { launcher: 'agentd_launcher.py' }, provides: { C6: '1' },
      requires: { 'runtime.python': '3.13.9' } },
  };
  write(join(contents, 'MacOS/AgenticComplex'), '', 0o755);
  write(join(contents, 'MacOS/AgenticComplexMetalAvatar'), '', 0o755);
  write(join(bundle, 'web-ui/payload/ui/main.html'), '');
  write(join(bundle, 'runtime.python/payload/bin/agentic-complex-python'), '', 0o755);
  write(join(bundle, 'agentd/payload/agentd_launcher.py'), '');
  write(join(bundle, 'agentd/payload/agentd/server.py'), '');
  for (const [id, spec] of Object.entries(specs)) {
    if (!skip.includes(id)) write(join(bundle, id, 'component.json'), manifest(id, spec, platform));
  }
  const ref = (id: string) => ({ id, version: specs[id]!.version ?? '1.0.0' });
  const lock = { schema: 'endfield-composition/v1', edition: 'portable', platform, created_at: '2026-11-19T00:00:00Z',
    host: ref('host'), components: ['renderer', 'web-ui', 'runtime.python', 'agentd'].map((id) => ({ ...ref(id), placement: 'bundle' })) };
  write(join(resources, 'composition.lock.json'), JSON.stringify(lock));
  return { contents, resources, bundle, lock: join(resources, 'composition.lock.json'), support: join(root, 'support') };
}

test('prepare writes missing_components and empty paths into config.json, and the supervisor does not start agentd', (t) => {
  const app = portableApp(temp(t), ['agentd']);
  const configPath = join(app.support, 'config.json');
  write(configPath, JSON.stringify({ agentd_port: 48999, support_dir: app.support, mute: true,
    agentd_dir: '/old', python: '/old/python', characters: [{ id: 'aster', name: '示例甲', avatar_app: '/Old.app' }] }));
  const composition = prepare(app.resources);
  assert.deepEqual(composition.missing, { agentd: 'componentMissing' });
  const writeComposition = (c: Composition) => configStore.update(configPath, (config) => {
    setComposition(config, c);
    return config;
  });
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
  writeComposition(prepare(whole.resources));
  assert.equal('missing_components' in JSON.parse(readFileSync(configPath, 'utf8')), false);
});

const baseConfig = (extra: Record<string, unknown>) => parseConfig(JSON.stringify({
  agentd_dir: '/a', python: '/p', agentd_port: 48999, support_dir: '/s', characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], ...extra,
}), { supportDir: '/s', agentdStateDir: '/st', catalog: () => null, platform: 'mac' });

const VOICES = { 'voice.gsv': { server: 'bin/gsv_server', sidecar: 'text-frontend/tools/text_sidecar.py' }, 'voice.breeze': { server: 'bin/breeze-server' } };
const GSV = VOICES['voice.gsv'];

/** `portableApp` plus the bundled voice engine `id`; `at`: its files on disk. */
function voiceApp(root: string, id: keyof typeof VOICES, platform: 'mac' | 'windows') {
  const lockPlatform = componentPlatform(platform), app = portableApp(root, [], lockPlatform), lock = JSON.parse(readFileSync(app.lock, 'utf8'));
  lock.components.push({ id, version: '1.0.0' });
  write(app.lock, JSON.stringify(lock));
  write(join(app.bundle, id, 'component.json'), manifest(id, { entrypoints: VOICES[id], requires: { 'runtime.python': '3.13.9' } }, lockPlatform));
  const at = Object.values(VOICES[id]).map((file) => join(app.bundle, id, 'payload', file));
  for (const file of at) write(file, '', 0o755);
  return { ...app, at };
}

test('a bundled voice engine goes to agentd; absent or broken it is left out and agentd still starts', (t) => {
  const root = temp(t);
  const paths = (c: Record<string, unknown>) => [c.gsv_server, c.gsv_sidecar_script, c.breeze_server].filter((x) => x !== undefined);
  const start = (resources: string, platform: 'mac' | 'windows' = 'mac') => {
    const written: Record<string, unknown> = { gsv_server: '/old', gsv_sidecar_script: '/old', breeze_server: '/old' }, composition = prepare(resources, platform);
    setComposition(written, composition);
    const config = composedConfig(baseConfig({ gsv_server: '/old', breeze_server: '/old' }), composition);
    assert.equal(preflightFailure(config), null);
    assert.deepEqual([config.gsvServer, config.gsvSidecarScript, config.breezeServer].filter((x) => x !== ''), paths(written));
    return { missing: composition.missing, paths: paths(written) };
  };
  for (const id of ['voice.gsv', 'voice.breeze'] as const) {
    for (const platform of ['mac', 'windows'] as const) {
      const app = voiceApp(join(root, id, platform), id, platform);
      assert.deepEqual(start(app.resources, platform), { missing: {}, paths: app.at });
    }
    const broken = voiceApp(join(root, id, 'broken'), id, 'mac');
    rmSync(broken.at.at(-1)!);
    assert.deepEqual(start(broken.resources), { missing: { [id]: 'entrypointMissing' }, paths: [] });
  }
  assert.deepEqual(start(portableApp(join(root, 'without')).resources), { missing: {}, paths: [] });
});

/** A store copy of `id` at 1.1.0 (agentd's components/store.py layout), named in `installed.json`; its payload. */
function storeCopy(store: string, id: string, spec: Spec & { files?: string[]; platform?: string; manifestId?: string }): string {
  const dir = join(store, id, '1.1.0');
  write(join(dir, 'component.json'), manifest(spec.manifestId ?? id, { version: '1.1.0', ...spec }, spec.platform));
  for (const file of spec.files ?? Object.values(spec.entrypoints ?? {})) write(join(dir, 'payload', file), '', 0o755);
  write(join(store, 'installed.json'), JSON.stringify({ [id]: '1.1.0' }));
  return join(dir, 'payload');
}

test('an installed store copy stands in for the bundled one; one that does not hold leaves the bundled one in use', (t) => {
  const root = temp(t);
  const cases: [string, Spec & { files?: string[]; platform?: string; manifestId?: string }, string | null][] = [
    ['good', { entrypoints: GSV }, null],
    ['another id', { entrypoints: GSV, manifestId: 'voice.other' }, 'manifestMismatch'],
    ['another platform', { entrypoints: GSV, platform: 'windows-x64' }, 'manifestInvalid'],
    ['an entrypoint gone', { entrypoints: GSV, files: ['bin/gsv_server'] }, 'entrypointMissing'],
    ['an entrypoint outside it', { entrypoints: GSV, files: [GSV.sidecar] }, 'entrypointMissing'],
    ['requires unmet', { entrypoints: GSV, requires: { 'runtime.python': '3.14.0' } }, 'requirementUnmet'],
    ['the host unmet', { entrypoints: GSV }, 'requirementUnmet'],
    ['another component unmet', { entrypoints: GSV }, 'requirementUnmet'],
  ];
  for (const [name, spec, reason] of cases) {
    const app = voiceApp(join(root, name), 'voice.gsv', 'mac'), store = join(root, name, 'store');
    if (name === 'the host unmet') {
      write(join(app.bundle, 'voice.gsv/component.json'), manifest('voice.gsv', { entrypoints: GSV, provides: { TTS: '1' } }));
      write(join(app.bundle, 'host/component.json'), manifest('host', { entrypoints: { executable: 'MacOS/AgenticComplex' },
        placed: { 'MacOS/AgenticComplex': 'MacOS/AgenticComplex' }, requires: { C6: '1', TTS: '1' } }));
    }
    if (name === 'another component unmet') {
      write(join(app.bundle, 'voice.gsv/component.json'), manifest('voice.gsv', { entrypoints: GSV, provides: { TTS: '1' } }));
      write(join(app.bundle, 'web-ui/component.json'), manifest('web-ui', { requires: { TTS: '1' } }));
    }
    const payload = storeCopy(store, 'voice.gsv', spec), lines: string[] = [];
    if (name === 'an entrypoint outside it') {
      write(join(root, 'elsewhere/gsv_server'), '', 0o755);
      symlinkSync(join(root, 'elsewhere'), join(payload, 'bin'), 'junction');
    }
    const composition = prepareComponents({ resources: app.resources, platform: 'mac', store, log: (line) => lines.push(line) });
    assert.deepEqual([composition.gsvServer, composition.gsvSidecar], reason === null ? Object.values(GSV).map((f) => join(payload, f)) : app.at, name);
    assert.deepEqual([composition.missing, composition.inUse.at(-1)!.source, lines.length], [{}, reason === null ? 'store' : 'bundle', reason === null ? 0 : 1], name);
    if (reason !== null) assert.ok(lines[0]!.endsWith(reason), lines[0]);
  }
});

test('a store copy older than the one the app carries is not used, and one that needs no exact Python outlives a runtime.python update', (t) => {
  const root = temp(t), app = portableApp(join(root, 'app')), lock = JSON.parse(readFileSync(app.lock, 'utf8')), PI = { node: 'node/bin/node' };
  lock.components.push({ id: 'harness.pi', version: '1.10.0' });
  write(app.lock, JSON.stringify(lock));
  write(join(app.bundle, 'harness.pi/payload', PI.node), '', 0o755);
  const inUse = (bundled: string) => {
    write(join(app.bundle, 'harness.pi/component.json'), manifest('harness.pi', { version: bundled, entrypoints: PI }));
    const store = join(root, bundled), payload = storeCopy(store, 'harness.pi', { entrypoints: PI });
    const { harnessSites } = prepareComponents({ resources: app.resources, platform: 'mac', store, log: () => {} });
    return harnessSites['harness.pi'] === payload ? 'store' : 'bundle';
  };
  assert.deepEqual(['1.10.0', '1.0.9'].map(inUse), ['bundle', 'store']);

  write(join(app.bundle, 'runtime.python/component.json'), manifest('runtime.python', { version: '3.13.10', entrypoints: { python: 'bin/agentic-complex-python' } }));
  const store = join(root, 'voice'), payload = storeCopy(store, 'voice.gsv', { entrypoints: GSV });
  assert.equal(prepareComponents({ resources: app.resources, platform: 'mac', store, log: () => {} }).gsvServer, join(payload, GSV.server));
});

test('the card table comes from the store copy, else the bundled one; an app with no copy of what is downloaded at first use reports nothing missing', (t) => {
  const root = temp(t), TABLE = { package: 'cardtable.acchar' }, lines: string[] = [];
  const table = (resources: string, store: string) => prepareComponents({ resources, platform: 'mac', store, log: (line) => lines.push(line) });
  const app = portableApp(join(root, 'bundled')), lock = JSON.parse(readFileSync(app.lock, 'utf8'));
  lock.components.push({ id: 'props.cardtable', version: '1.0.0' });
  write(app.lock, JSON.stringify(lock));
  write(join(app.bundle, 'props.cardtable/component.json'), manifest('props.cardtable', { entrypoints: TABLE }));
  write(join(app.bundle, 'props.cardtable/payload/cardtable.acchar'), '');
  assert.equal(table(app.resources, join(root, 'none')).cardTable, join(app.bundle, 'props.cardtable/payload/cardtable.acchar'));

  const bare = portableApp(join(root, 'bare')), without = table(bare.resources, join(root, 'none'));
  assert.deepEqual([without.missing, without.cardTable, without.harnessSites, without.gsvServer, without.inUse], [{}, null, {}, null, []]);
  const store = join(root, 'store'), payload = storeCopy(store, 'props.cardtable', { entrypoints: TABLE });
  for (const { resources } of [app, bare]) {
    const stored = table(resources, store);
    assert.deepEqual([stored.cardTable, stored.inUse.map((c) => [c.id, c.source])], [join(payload, 'cardtable.acchar'), [['props.cardtable', 'store']]]);
  }
  assert.deepEqual(lines, []);
});

test('the renderer does not start without its component, and an exit that a restart cannot help fails it at once', () => {
  assert.equal(rendererPreflight(baseConfig({ missing_components: { renderer: 'componentMissing' } }))?.kind, 'failed');
  assert.equal(rendererPreflight(baseConfig({ missing_components: { agentd: 'componentMissing' } })), null);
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
