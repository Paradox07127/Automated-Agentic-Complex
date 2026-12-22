import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentdArguments } from '../src/common/agentd.ts';
import { type Catalog, componentStoreDir, type ConfigContext, launchCharacter, parseConfig, SERVICE_DEFAULTS,
  serviceRecord, ServiceRecordError, startupCharacter, storedServiceRecord } from '../src/common/config.ts';
import { DEFAULT_SUPPORT_DIR, loadConfig, supportDirOf } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { DEFAULT_PLUGINS } from '../src/common/plugins.ts';
import { defaultDirs, picturesFolder } from '../src/main/platform/index.ts';
import { hostSocketPath } from '../src/main/renderer/link.ts';
import { rendererArguments } from '../src/main/renderer/supervisor.ts';
import { writeLibrary } from './character-package.ts';

const EMPTY_LIBRARY = fileURLToPath(new URL('../../../protocol/character-library/fixtures/empty-library/current.json', import.meta.url));
const BASE = { agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810 };
const ASTER = { ...BASE, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }] };

function ctx(catalog: Catalog | null = null): ConfigContext {
  return { supportDir: '/support', agentdStateDir: '/state', catalog: () => catalog, platform: 'mac' };
}

const parse = (o: unknown, c = ctx()) => parseConfig(JSON.stringify(o), c);

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'config-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an empty character library is a valid config: no characters, no character, agentd started without --character', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, character_catalog: EMPTY_LIBRARY, support_dir: dir }));
    const config = loadConfig(path);
    assert.deepEqual(config.characters, []);
    assert.equal(config.character, '');
    assert.equal(config.avatarApp, '');
    assert.equal(config.characterCatalog, EMPTY_LIBRARY);
    const args = agentdArguments(config, { launcherScript: 'l.py', parentPid: 1, platform: 'mac', uid: 501, character: launchCharacter(config, 'aster') });
    assert.ok(!args.includes('--character'));
    assert.deepEqual(args.slice(args.indexOf('--character-catalog'), args.indexOf('--character-catalog') + 2), ['--character-catalog', EMPTY_LIBRARY]);
  });
});

test('startup keeps the exact damaged preference and can tell agentd to launch without a role despite a healthy roster', () => {
  const catalog: Catalog = { characters: [{ id: 'birch', name: 'Birch', renderEnabled: false }],
    defaultCharacterID: 'birch', damagedCharacters: ['aster'], damagedDefault: 'aster' };
  const config = parse({ ...BASE, character_catalog: '/library/catalog.json' }, ctx(catalog));
  assert.equal(startupCharacter(config, undefined), 'aster');
  assert.equal(startupCharacter(config, 'birch'), 'birch');
  const chosen = parse({ ...BASE, character_catalog: '/library/catalog.json', character: 'birch' }, ctx(catalog));
  assert.equal(startupCharacter(chosen, undefined), 'birch');
  assert.equal(startupCharacter(chosen, 'aster'), 'aster');
  const args = agentdArguments(config, { launcherScript: 'l.py', parentPid: 1, platform: 'mac', uid: 501, character: '' });
  assert.deepEqual(args.slice(args.indexOf('--character'), args.indexOf('--character') + 2), ['--character', '']);
});

/** A library of `aster` (bundle entry with `vulkan_frame`), `birch` (unless `framed` names it, no `vulkan_frame`) and text-only
 * `aide`, as package files. */
function writeVulkanLibrary(dir: string, framed = ['aster']): string {
  const ref = (file: string) => ({ file });
  const drawn = (id: string) => ({ id, entries: {
    'character.json': { id, display: { name: { 'zh-Hans': id } }, components: { render: { native_bundle: ref('bundle.json') } } },
    'bundle.json': { schema: 'metal-native-character-bundle/v1', characters: [{ id, graph: ref('graph/frame-graph.json'),
      ...(framed.includes(id) ? { vulkan_frame: ref('vulkan/frame.bin') } : {}) }] } } });
  return writeLibrary(join(dir, 'library'), [drawn('aster'), drawn('birch'),
    { id: 'aide', entries: { 'character.json': { id: 'aide', display: { name: { 'zh-Hans': 'aide' } }, components: {} } } }],
  { default_character: 'aster' });
}

test('both renderers get only --character-catalog; on Windows a character draws only when its bundle entry has vulkan_frame', () => {
  withTemp((dir) => {
    const catalog = writeVulkanLibrary(dir);
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
    const windows = loadConfig(path, 'windows');
    assert.deepEqual(windows.characters.map((c) => [c.id, c.avatarArgs, c.renderEnabled]),
      [['aster', ['--character-catalog', catalog], true], ['birch', ['--character-catalog', catalog], false],
        ['aide', ['--character-catalog', catalog], false]]);
    const args = rendererArguments({ config: windows, settings: {}, state: {}, character: 'aster', parentPid: 1, startupPath: '/s',
      socketPath: '\\\\.\\pipe\\p', captureDir: '/c', platform: 'windows' });
    assert.deepEqual(args.slice(-4), ['--character-catalog', catalog, '--agentic-complex-host-socket', '\\\\.\\pipe\\p']);
    assert.ok(!args.includes('--package') && !args.includes('--package-of'));
    assert.deepEqual(loadConfig(path, 'mac').characters.map((c) => [c.id, c.avatarArgs, c.renderEnabled]),
      [['aster', ['--character-catalog', catalog], true], ['birch', ['--character-catalog', catalog], true],
        ['aide', ['--character-catalog', catalog], false]]);
    writeVulkanLibrary(dir, ['aster', 'birch']);
    assert.deepEqual(loadConfig(path, 'windows').characters.map((c) => c.renderEnabled), [true, true, false]);
  });
});

test('a setting of the wrong type takes its default with a warning, which loadConfig logs; the config still loads', async () => {
  const c = parse({ ...ASTER, harness_sites: { 'harness.pi': 1 }, gsv_server: 1, breeze_server: 1, share_actions: 'yes', plugins: ['light_ai'],
    components_index: 'ftp://host/i.json', characters: [{ id: 3, name: 'A', avatar_app: '/A.app' }] });
  assert.deepEqual([c.harnessSites, c.gsvServer, c.breezeServer, c.shareActions, c.plugins, c.componentsIndex, c.characters, c.character],
    [{}, '', '', false, DEFAULT_PLUGINS, null, [], '']);
  assert.deepEqual(c.warnings, ['字段 characters.Index 0.id 类型错误，用默认值', '字段 harness_sites.harness.pi 类型错误，用默认值',
    '字段 gsv_server 类型错误，用默认值', '字段 breeze_server 类型错误，用默认值', '字段 plugins 类型错误，用默认值', '字段 share_actions 类型错误，用默认值',
    '字段 components_index 不是 http(s) 地址，用默认值']);
  assert.deepEqual(parse(ASTER).warnings, []);
  const dir = mkdtempSync(join(tmpdir(), 'config-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...ASTER, share_actions: 'yes', support_dir: dir }));
    assert.equal(loadConfig(path).shareActions, false);
    await flushLogs();
    assert.match(readFileSync(join(dir, 'logs/companion.log'), 'utf8'), /companion: WARN config 字段 share_actions 类型错误，用默认值/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a state dir of another name keeps the component store inside it: its start-up clean-up must not reach the folders beside it', () => {
  assert.equal(componentStoreDir('/Users/u/proj/state', 'mac'), '/Users/u/proj/state/components');
  assert.equal(componentStoreDir('/st/', 'mac'), '/st/components');
  assert.equal(componentStoreDir('D:\\proj\\state\\', 'windows'), 'D:\\proj\\state\\components');
  assert.equal(componentStoreDir('D:\\proj\\agentd', 'windows'), 'D:\\proj\\components');
});

test('two configs in different directories without support_dir take the one lock of the support dir whose C3 path they share', () => {
  withTemp((dir) => {
    const paths = ['a', 'b'].map((name) => {
      const path = join(dir, name, 'config.json');
      mkdirSync(dirname(path));
      writeFileSync(path, JSON.stringify(ASTER));
      return path;
    });
    // Electron keeps its single-instance lock in userData, `<support dir>/electron`.
    const locks = paths.map((path) => join(supportDirOf(path, DEFAULT_SUPPORT_DIR), 'electron'));
    const sockets = paths.map((path) => hostSocketPath(loadConfig(path).supportDir, 501));
    assert.equal(sockets[0], sockets[1]);
    assert.equal(locks[0], locks[1]);
    assert.equal(supportDirOf(paths[0]!, DEFAULT_SUPPORT_DIR), loadConfig(paths[0]!).supportDir);
  });
});

test("the installed app's directories: ~/Library on macOS; on Windows %APPDATA%, and agentd's state under %LOCALAPPDATA%, outside it", () => {
  assert.deepEqual(defaultDirs('darwin', {}, '/Users/a'), { supportDir: '/Users/a/Library/Application Support/local.agenticcomplex.companion',
    agentdStateDir: '/Users/a/Library/Application Support/AgenticComplex/agentd', webLogsDir: '/Users/a/Library/Logs/AgenticComplex' });
  const windows = defaultDirs('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a');
  assert.deepEqual(windows, { supportDir: 'C:\\Users\\a\\AppData\\Roaming\\local.agenticcomplex.companion',
    agentdStateDir: 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\agentd', webLogsDir: 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\Logs' });
  assert.equal(defaultDirs('win32', {}, 'C:\\Users\\a').webLogsDir, 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\Logs');
  assert.ok(!windows.agentdStateDir.toLowerCase().startsWith(`${windows.supportDir.toLowerCase()}\\`));
});

test('Breeze uses the API only when selected and refuses to start without a local command', () => {
  const defaults = parse(ASTER);
  assert.equal(defaults.voiceProvider, 'breeze_cpp');
  assert.equal(defaults.services.tts_breeze.mode, 'off');
  assert.equal(defaults.services.tts_breeze.url, 'http://127.0.0.1:8090');
  const local = { mode: 'local', url: 'http://127.0.0.1:8090', command: ['breeze-server', '--port', '8090'] };
  const c = parse({ ...ASTER, voice_provider: 'breeze_api', services: { tts_breeze: local } });
  assert.equal(c.voiceProvider, 'breeze_api');
  assert.equal(c.services.tts_breeze.mode, 'local');
  assert.deepEqual(c.services.tts_breeze.command, local.command);
  const invalid = parse({ ...ASTER, voice_provider: 'breeze_api', services: { tts_breeze: { mode: 'local', url: local.url } } });
  assert.equal(invalid.services.tts_breeze.mode, 'off');
  assert.ok(invalid.warnings.some((warning) => warning.includes('tts_breeze')));
});

test('only the mocap service runs from the app itself, as its default', () => {
  const c = parse({ ...ASTER, services: { motion: { mode: 'app' } } });
  assert.deepEqual([c.services.mocap.mode, c.services.motion.mode], ['app', 'off']);
  assert.ok(c.warnings.some((warning) => warning.includes('motion')));
});

test('a model service over http is allowed for loopback, RFC1918, Tailscale and .local hosts, and refused for public hosts', () => {
  for (const url of ['http://127.0.0.1:11434/v1', 'http://10.0.0.5:8000/v1', 'http://172.16.4.2:8000/v1',
    'http://192.168.1.50:8000/v1', 'http://100.64.0.1:8000/v1', 'http://mac-studio.local:11434/v1']) {
    assert.equal(serviceRecord('llm', { ...SERVICE_DEFAULTS.llm, mode: 'url', url }).url, url);
  }
  for (const url of ['http://api.example.com/v1', 'http://gpu-box:11434/v1']) {
    assert.throws(() => serviceRecord('llm', { ...SERVICE_DEFAULTS.llm, mode: 'url', url }), (e) => e instanceof ServiceRecordError && e.field === 'url', url);
  }
  assert.equal(serviceRecord('llm', { ...SERVICE_DEFAULTS.llm, mode: 'url', url: 'https://api.example.com/v1' }).url, 'https://api.example.com/v1');
  assert.equal(serviceRecord('tts', { ...SERVICE_DEFAULTS.tts, mode: 'url', url: 'http://10.0.0.5:9888' }).url, 'http://10.0.0.5:9888');
});

test('a voice service, which carries her text and a key, is refused over http to a public host as the model service is', () => {
  for (const id of ['tts', 'tts_api', 'tts_openai', 'tts_breeze'] as const) {
    for (const url of ['http://tts.example.com/v1', 'http://gpu-box:9880']) {
      assert.throws(() => serviceRecord(id, { ...SERVICE_DEFAULTS[id], mode: 'url', url }),
        (e) => e instanceof ServiceRecordError && e.field === 'url' && e.message === `服务 ${id} 的地址须使用 https://（本机或局域网可使用 http://）`, `${id} ${url}`);
    }
    for (const url of ['https://tts.example.com/v1', 'http://192.168.1.50:9880', 'http://mac-studio.local:9880']) {
      assert.equal(serviceRecord(id, { ...SERVICE_DEFAULTS[id], mode: 'url', url }).url, url, `${id} ${url}`);
    }
  }
  assert.equal(serviceRecord('motion', { ...SERVICE_DEFAULTS.motion, mode: 'url', url: 'http://gpu:48830' }).url, 'http://gpu:48830');
});

test('a stored record over http to a public host reads back for the editor, and launch still refuses it with its text as a warning', () => {
  for (const id of ['tts_openai', 'tts_breeze', 'llm'] as const) {
    const record = { ...SERVICE_DEFAULTS[id], mode: 'url', url: 'http://api.example.com/v1' } as const;
    assert.deepEqual(storedServiceRecord(id, record), record, id);
    const c = parse({ ...ASTER, services: { [id]: record } });
    assert.equal(c.services[id].mode, 'off', id);
    assert.ok(c.warnings.some((warning) => warning.includes(id)), id);
  }
});

test('a service address agentd would refuse is refused: not http or https, with user information, a query or a fragment, or blank around it', () => {
  const urls = ['ws://127.0.0.1:9888', 'wss://127.0.0.1:9888', 'http://me:pw@127.0.0.1:9888', 'http://me@127.0.0.1:9888',
    'http://127.0.0.1:9888/?a=1', 'http://127.0.0.1:9888/#x', ' http://127.0.0.1:9888', 'http://127.0.0.1:9888\n'];
  for (const id of ['tts', 'tts_api', 'tts_openai', 'tts_breeze', 'motion', 'mocap', 'llm'] as const) {
    for (const url of urls) {
      assert.throws(() => serviceRecord(id, { ...SERVICE_DEFAULTS[id], mode: 'url', url }), (e) => e instanceof ServiceRecordError && e.field === 'url', `${id} ${url}`);
    }
  }
  assert.throws(() => serviceRecord('tts', { mode: 'ssh', url: 'http://127.0.0.1:9888 ', ssh_host: 'gpu' }), (e) => e instanceof ServiceRecordError && e.field === 'url');
  assert.equal(serviceRecord('motion', { ...SERVICE_DEFAULTS.motion, mode: 'url', url: 'https://gpu:48830/m' }).url, 'https://gpu:48830/m');
});

test('photos go to the system\'s own pictures folder, which Windows may have moved; without one, to ~/Pictures', () => {
  const app = (getPath: () => string) => ({ getPath }) as unknown as Parameters<typeof picturesFolder>[0];
  const moved = join('D:', 'OneDrive', '图片');
  assert.equal(picturesFolder(app(() => moved), '/home/u'), moved);
  assert.equal(picturesFolder(app(() => { throw new Error("Failed to get 'pictures' path"); }), '/home/u'), join('/home/u', 'Pictures'));
});
