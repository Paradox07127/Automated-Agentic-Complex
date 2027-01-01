import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unwatchFile, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { componentStoreDir, parseConfig, SERVICE_DEFAULTS, launchCharacter, serviceRecord, ServiceRecordError, storedServiceRecord } from '../src/common/config.ts';
import { configPathFromArgs, DEFAULT_AGENTD_STATE_DIR, DEFAULT_SUPPORT_DIR, loadConfig, supportDirOf, unloadedConfig, watchConfig } from '../src/main/config.ts';
import { configStore } from '../src/main/config-store.ts';
import { picturesFolder } from '../src/main/platform/index.ts';
import { writeLibrary } from './character-library.ts';
import { sleep, until } from './wait.ts';

const EMPTY_LIBRARY = fileURLToPath(new URL('../../../protocol/character-library/fixtures/empty-library/current.json', import.meta.url));
const BASE = { agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810 };
const ASTER = { ...BASE, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }] };

const parse = (o: unknown) => parseConfig(JSON.stringify(o), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });

function configFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'config-')), path = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path, write: (o: object) => writeFileSync(path, JSON.stringify(o)) };
}

test('the app starts with an empty character library, with a value of the wrong type and without a pictures folder', (t) => {
  const { dir, path, write } = configFile(t);
  write({ ...BASE, character_catalog: EMPTY_LIBRARY, support_dir: dir });
  assert.equal(loadConfig(path).character, '');
  const c = parse({ ...ASTER, gsv_server: 1, plugins: ['light_ai'] });
  assert.deepEqual([c.character, c.warnings.length], ['aster', 2]);
  const noPictures = { getPath: () => { throw new Error("Failed to get 'pictures' path"); } };
  assert.equal(picturesFolder(noPictures as Parameters<typeof picturesFolder>[0], '/home/u'), join('/home/u', 'Pictures'));
});

test('one that loads and is drawn starts for a character that does not load', () => {
  const roster = parseConfig(JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: '/library/current.json' }), { supportDir: '/support', agentdStateDir: '/state', platform: 'mac',
    catalog: () => ({ characters: [['aide', false], ['birch', true], ['cedar', true]].map(([id, drawn]) => ({ id: id as string, name: '', renderEnabled: drawn as boolean })), worn: [], defaultCharacterID: 'cedar' }) });
  const starts = (last: string, ...failed: string[]) => launchCharacter(roster, last, (id) => failed.includes(id));
  assert.deepEqual([starts('birch'), starts('birch', 'birch'), starts('cedar', 'cedar'), starts('birch', 'birch', 'cedar'), starts('birch', 'aide', 'birch', 'cedar')],
    ['birch', 'cedar', 'birch', 'aide', '']);
});

test('the launch reads the characters from the catalog alone: only one with a Vulkan frame is drawn on Windows, and one of an older library starts as she is', (t) => {
  const { dir, path, write } = configFile(t);
  const catalog = writeLibrary(join(dir, 'library'), [{ id: 'aster', name: '示例甲', gender: 'female', render: true, vulkan_frame: true }, { id: 'birch', render: true, vulkan_frame: false },
    { id: 'aide', render: false, vulkan_frame: false }, { id: 'cedar' }]);
  write({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir });
  const shown = (platform: 'mac' | 'windows') => loadConfig(path, platform).characters.map((c) => c.renderEnabled);
  assert.deepEqual([shown('windows'), shown('mac')], [[true, false, false, undefined], [true, true, false, undefined]]);
  const config = loadConfig(path, 'windows');
  assert.deepEqual(config.characters.map((c) => [c.name, c.gender]), [['示例甲', 'female'], ['birch', undefined], ['aide', undefined], ['cedar', undefined]]);
  assert.equal(launchCharacter(config, 'cedar'), 'cedar');
});

test('a state dir of another name keeps the component store inside it: its start-up clean-up must not reach the folders beside it', () => {
  assert.equal(componentStoreDir('/Users/u/proj/state/', 'mac'), '/Users/u/proj/state/components');
  assert.equal(componentStoreDir('D:\\proj\\state\\', 'windows'), 'D:\\proj\\state\\components');
  assert.equal(componentStoreDir('D:\\proj\\agentd', 'windows'), 'D:\\proj\\components');
});

test('the instance lock is on the support dir the app runs with; a config.json that names none, or is damaged, keeps to its own folder', (t) => {
  const { dir, path, write } = configFile(t);
  for (const named of [{ support_dir: join(dir, 'other') }, {}]) {
    write({ ...ASTER, ...named });
    assert.equal(supportDirOf(path), loadConfig(path).supportDir);
  }
  assert.deepEqual([loadConfig(path).supportDir, loadConfig(path).agentdStateDir], [dir, join(dir, 'agentd')]);
  assert.deepEqual([dir, DEFAULT_SUPPORT_DIR].map((d) => unloadedConfig(d).agentdStateDir), [join(dir, 'agentd'), DEFAULT_AGENTD_STATE_DIR]);
  writeFileSync(path, '{ damaged');
  assert.equal(supportDirOf(configPathFromArgs(['app', '--config', path])), dir);
});

test('a config.json that breaks while the app runs is told with its reason, and again once it loads; a save tells nothing', async (t) => {
  const { path, write } = configFile(t);
  write(BASE);
  const told: (string | null)[] = [];
  watchConfig(path, () => loadConfig(path), null, (error) => { told.push(error); }, 20);
  t.after(() => unwatchFile(path));
  await sleep(60);
  configStore.update(path, (saved) => ({ ...saved, mute: true }));
  await sleep(100);
  assert.deepEqual(told, []);
  writeFileSync(path, '{ damaged');
  assert.ok(await until(5, () => told.length === 1));
  assert.ok(told[0]);
  write(BASE);
  assert.ok(await until(5, () => told.length === 2));
  assert.equal(told[1], null);
});

const VOICES = ['tts_api', 'tts_openai', 'tts_breeze'] as const;
const record = (id: keyof typeof SERVICE_DEFAULTS, url: string) => ({ ...SERVICE_DEFAULTS[id], mode: 'url' as const, url });

test('text, keys and tokens for a service never go in the clear past the local network', () => {
  for (const id of [...VOICES, 'llm', 'motion', 'mocap'] as const) {
    for (const url of ['http://api.example.com/v1', 'http://nas.lan.example.com:1', 'http://8.8.8.8:1', 'http://134744072:1', 'http://172.32.0.1:1', 'http://[2001:db8::1]:1']) {
      assert.throws(() => serviceRecord(id, record(id, url)), ServiceRecordError, `${id} ${url}`);
      assert.equal(parse({ ...ASTER, services: { [id]: record(id, url) } }).services[id].mode, SERVICE_DEFAULTS[id].mode);
    }
    for (const url of ['https://api.example.com/v1', 'http://127.0.0.1:1', 'http://10.0.0.5:1', 'http://172.16.4.2:1', 'http://192.168.1.50:1',
      'http://100.64.0.1:1', 'http://mac-studio.local:1', 'http://gpu-box:9880', 'http://nas.lan:1', 'http://nas.home.arpa:1', 'http://host.docker.internal:1',
      'http://gpu.tail1234.ts.net:1', 'http://[fd12::5]:1', 'http://[fe80::1]:1']) assert.equal(serviceRecord(id, record(id, url)).url, url);
  }
});

test('a service address agentd takes as off is refused', () => {
  for (const url of ['ws://127.0.0.1:9888', 'http://me:pw@127.0.0.1:9888', 'http://127.0.0.1:9888/?a=1', 'http://127.0.0.1:9888/#x', ' http://127.0.0.1:9888',
    'http://127.0.0.1:0', 'http://@127.0.0.1:9888', 'http:\t//user:pw@127.0.0.1:9888', 'http://127.0.0.1:9888/a\nb']) {
    assert.throws(() => serviceRecord('motion', record('motion', url)), ServiceRecordError, url);
  }
});

test('motion generation and mocap are built in until another way was saved; no other service can be', () => {
  const modes = (services: object) => { const c = parse({ ...ASTER, services }); return [c.services.motion.mode, c.services.mocap.mode, c.services.llm.mode, c.warnings.length]; };
  assert.deepEqual(modes({}), ['app', 'app', 'off', 0]);
  assert.deepEqual(modes({ motion: { mode: 'off' }, mocap: { mode: 'app' } }), ['off', 'app', 'off', 0]);
  assert.deepEqual(modes({ motion: { mode: 'app' }, mocap: record('mocap', 'http://127.0.0.1:1'), llm: { mode: 'app' } }), ['app', 'url', 'off', 1]);
});

test('a command the shell runs here is asked only on this machine', () => {
  assert.throws(() => serviceRecord('motion', { ...SERVICE_DEFAULTS.motion, mode: 'local', command: ['/bin/x'], url: 'http://10.0.0.5:9888' }), ServiceRecordError);
});

test('a service saved in the ssh mode of an earlier version reads as its address, in the file and in the editor', () => {
  const saved = { mode: 'ssh', url: 'http://127.0.0.1:19888', ssh_host: 'gpu-box', start_script: '/srv/start.sh', command: [], cwd: '' };
  for (const id of [...VOICES, 'motion', 'mocap', 'llm'] as const) {
    const config = parse({ ...ASTER, services: { [id]: saved } }), address = { mode: 'url', url: saved.url, command: [], cwd: '' };
    assert.deepEqual([config.services[id], config.warnings, storedServiceRecord(id, saved)], [address, [], address], id);
  }
});

test('the component index is read over https, or from this machine', () => {
  for (const url of ['https://example.com/index.json', 'http://127.0.0.1:8000/index.json']) assert.equal(parse({ ...ASTER, components_index: url }).warnings.length, 0, url);
  assert.equal(parse({ ...ASTER, components_index: 'http://10.0.0.5/index.json' }).warnings.length, 1);
});
