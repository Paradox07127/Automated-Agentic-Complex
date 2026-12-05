import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentdArguments } from '../src/common/agentd.ts';
import { type Catalog, catalogDocumentFromObject, CatalogError, componentStoreDir, type ConfigContext, configLogLine, launchCharacter, parseConfig, SERVICE_DEFAULTS, serviceRecord, ServiceRecordError, startupCharacter } from '../src/common/config.ts';
import {
  configPathFromArgs, DEFAULT_AGENTD_STATE_DIR, DEFAULT_SUPPORT_DIR, DEFAULT_WEB_LOGS_DIR, loadConfig, quitAfterFromArgs, supportDirOf,
} from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { DEFAULT_PLUGINS } from '../src/common/plugins.ts';
import { defaultDirs, windowsFolders } from '../src/main/platform/index.ts';
import { hostSocketPath } from '../src/main/renderer/link.ts';
import { rendererArguments } from '../src/main/renderer/supervisor.ts';

const EMPTY_LIBRARY = fileURLToPath(new URL('../../../protocol/character-library/fixtures/empty-library/current.json', import.meta.url));
const BASE = { agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810 };
const ASTER = { ...BASE, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }] };

function ctx(catalog: Catalog | null = null): ConfigContext {
  return { supportDir: '/support', agentdStateDir: '/state', catalog: () => catalog };
}

const parse = (o: unknown, c = ctx()) => parseConfig(JSON.stringify(o), c);
const fails = (o: unknown, message: string, c = ctx()) => assert.throws(() => parse(o, c), { message }, message);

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
    const args = agentdArguments(config, { launcherScript: 'l.py', parentPid: 1, uid: 501, character: launchCharacter(config, 'aster') });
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
  const args = agentdArguments(config, { launcherScript: 'l.py', parentPid: 1, uid: 501, character: '' });
  assert.deepEqual(args.slice(args.indexOf('--character'), args.indexOf('--character') + 2), ['--character', '']);
});

test('agentd gets --gsv-server, --gsv-sidecar-python <config.python> and --gsv-sidecar-script only when both gsv paths are set', () => {
  const gsv = (o: Record<string, unknown>) => {
    const args = agentdArguments(parse({ ...ASTER, ...o }), { launcherScript: 'l.py', parentPid: 1, uid: 501, character: 'aster' });
    return args.flatMap((a, i) => (a.startsWith('--gsv-') ? [a, args[i + 1]] : []));
  };
  const server = '/app/components/voice.gsv/payload/bin/gsv_server';
  const script = '/app/components/voice.gsv/payload/text-frontend/tools/text_sidecar.py';
  assert.deepEqual(gsv({ gsv_server: server, gsv_sidecar_script: script }),
    ['--gsv-server', server, '--gsv-sidecar-python', '/a/python', '--gsv-sidecar-script', script]);
  assert.deepEqual(gsv({}), []);
  assert.deepEqual(gsv({ gsv_server: server, gsv_sidecar_script: '' }), []);
  assert.deepEqual(gsv({ gsv_server: '', gsv_sidecar_script: script }), []);
});

test('only the keys agentd cannot start without are required; without characters there is none', () => {
  for (const key of Object.keys(BASE)) {
    const o: Record<string, unknown> = { ...BASE, characters: [{ id: 'a', name: 'A', avatar_app: '/A.app' }] };
    delete o[key];
    fails(o, `缺少字段 ${key}`);
  }
  assert.deepEqual([parse(BASE).characters, parse(BASE).character, parse(BASE).avatarApp, parse(BASE).warnings], [[], '', '', []]);
  const nameless = parse({ ...BASE, characters: [{ name: 'A', avatar_app: '/A.app' }] });
  assert.deepEqual([nameless.characters, nameless.warnings], [[], ['缺少字段 id，用默认值']]);
});

test('a required value of the wrong type is 字段 <path> 类型错误', () => {
  fails({ ...ASTER, agentd_port: '48810' }, '字段 agentd_port 类型错误');
  fails({ ...ASTER, agentd_port: null }, '字段 agentd_port 类型错误');
  // Keys this shell does not read are not checked.
  assert.equal(parse({ ...ASTER, voice_hotkey: 1, screen_context_level: 1, battery_low_fps: 'x', viewport: 1, notify_done: 1,
    system_notifications: 'x' }).character, 'aster');
  assert.throws(() => parseConfig('{', ctx()), { message: 'JSON 无效' });
});

test('characters: empty, fallback on unknown selection, and the library that does not read', () => {
  assert.equal(parse({ ...BASE, characters: [] }).character, '');
  assert.equal(parse({ ...BASE, characters: [{ id: 'a', name: 'A', avatar_app: '/A.app' }], character: 'b' }).character, 'a');
  assert.deepEqual(parse({ ...BASE, character_catalog: '/lib/current.json' }).warnings, ['角色目录读不了，没有角色：/lib/current.json：不存在']);
  const rendered: Catalog = { characters: [{ id: 'a', name: 'A', renderEnabled: true }], defaultCharacterID: 'a' };
  fails({ ...BASE, character_catalog: '/lib/current.json' }, '角色目录需要 avatar_app', ctx(rendered));
  const broken: ConfigContext = { ...ctx(), catalog: () => { throw new CatalogError('unsupported_catalog_schema'); } };
  const unread = parse({ ...BASE, character_catalog: '/lib/current.json' }, broken);
  assert.deepEqual([unread.characters, unread.character, unread.warnings],
    [[], '', ['角色目录读不了，没有角色：/lib/current.json：unsupported_catalog_schema']]);
  const textOnly: Catalog = { characters: [{ id: 'a', name: 'A', renderEnabled: false }, { id: 'b', name: 'B', renderEnabled: false }],
    defaultCharacterID: 'b' };
  const config = parse({ ...BASE, character_catalog: '/lib/current.json' }, ctx(textOnly));
  assert.equal(config.character, 'b');
  assert.deepEqual(config.characters[0], { id: 'a', name: 'A', avatarApp: '', avatarArgs: ['--character-catalog', '/lib/current.json'],
    renderEnabled: false });
});

/** A library of `aster` (bundle entry with `vulkan_frame`), `birch` (unless `framed` names it, no `vulkan_frame`, only a stale
 * `vulkan/frame.bin` on disk) and text-only `aide`. */
function writeVulkanLibrary(dir: string, framed = ['aster']): { catalog: string; aster: string; birch: string } {
  const library = join(dir, 'library');
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(join(library, file)), { recursive: true });
    writeFileSync(join(library, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const ref = (file: string) => ({ file, sha256: '0'.repeat(64), byte_count: 0 });
  write('current.json', { schema: 'endfield-character-library/v1', default_character: 'aster', characters: ['aster', 'birch', 'aide']
    .map((id) => ({ id, definition: ref(`packages/${id}/${id[0]!.repeat(64)}/character.json`) })) });
  for (const id of ['aster', 'birch']) {
    write(`packages/${id}/${id[0]!.repeat(64)}/character.json`, { id, display: { name: { 'zh-Hans': id } },
      components: { render: { native_bundle: ref('runtime/bundle.json') } } });
    write(`packages/${id}/${id[0]!.repeat(64)}/runtime/bundle.json`, { schema: 'metal-native-character-bundle/v1', characters: [{ id,
      graph: ref(`characters/${id}/graph/frame-graph.json`), ...(framed.includes(id) ? { vulkan_frame: ref(`characters/${id}/vulkan/frame.bin`) } : {}) }] });
  }
  write(`packages/birch/${'birch'[0]!.repeat(64)}/runtime/characters/birch/vulkan/frame.bin`, 'stale');
  write(`packages/aide/${'a'.repeat(64)}/character.json`, { id: 'aide', display: { name: { 'zh-Hans': 'aide' } }, components: {} });
  return { catalog: join(library, 'current.json'), aster: join(library, `packages/aster/${'aster'[0]!.repeat(64)}/runtime/characters/aster`),
    birch: join(library, `packages/birch/${'birch'[0]!.repeat(64)}/runtime/characters/birch`) };
}

test('Windows: a library character launches efw with --package <its character directory> only when its bundle entry has vulkan_frame', () => {
  withTemp((dir) => {
    const { catalog, aster } = writeVulkanLibrary(dir);
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
    const windows = loadConfig(path, 'windows');
    assert.deepEqual(windows.characters.map((c) => [c.id, c.avatarArgs, c.renderEnabled]),
      [['aster', ['--package', aster, '--package-of', `aster=${aster}`], true], ['birch', [], false], ['aide', [], false]]);
    const args = rendererArguments({ config: windows, settings: {}, state: {}, character: 'aster', parentPid: 1, startupPath: '/s',
      socketPath: '\\\\.\\pipe\\p', captureDir: '/c', platform: 'windows' });
    assert.deepEqual(args.slice(-6), ['--package', aster, '--package-of', `aster=${aster}`, '--agentic-complex-host-socket', '\\\\.\\pipe\\p']);
    assert.ok(!args.includes('--character-catalog'));
    // macOS: every character gets the library, as before.
    assert.deepEqual(loadConfig(path, 'mac').characters.map((c) => [c.id, c.avatarArgs, c.renderEnabled]),
      [['aster', ['--character-catalog', catalog], true], ['birch', ['--character-catalog', catalog], true],
        ['aide', ['--character-catalog', catalog], false]]);
  });
});

test('Windows: efw gets --package-of <id>=<character directory> for every character it can draw, so set_character needs no restart', () => {
  withTemp((dir) => {
    const { catalog, aster, birch } = writeVulkanLibrary(dir, ['aster', 'birch']);
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
    const both = ['--package-of', `aster=${aster}`, '--package-of', `birch=${birch}`];
    // The text-only aide has no vulkan_frame, so it is in no list.
    assert.deepEqual(loadConfig(path, 'windows').characters.map((c) => [c.id, c.avatarArgs, c.renderEnabled]),
      [['aster', ['--package', aster, ...both], true], ['birch', ['--package', birch, ...both], true], ['aide', [], false]]);
    assert.deepEqual(loadConfig(path, 'mac').characters.map((c) => c.avatarArgs),
      [['--character-catalog', catalog], ['--character-catalog', catalog], ['--character-catalog', catalog]]);
  });
});

test('a setting of the wrong type takes its default with a warning, which loadConfig logs; the config still loads', async () => {
  const c = parse({ ...ASTER, harness_sites: { 'harness.pi': 1 }, gsv_server: 1, share_page_text: 'yes', plugins: ['light_ai'],
    components_index: 'ftp://host/i.json', characters: [{ id: 3, name: 'A', avatar_app: '/A.app' }] });
  assert.deepEqual([c.harnessSites, c.gsvServer, c.sharePageText, c.plugins, c.componentsIndex, c.characters, c.character],
    [{}, '', false, DEFAULT_PLUGINS, null, [], '']);
  assert.deepEqual(c.warnings, ['字段 characters.Index 0.id 类型错误，用默认值', '字段 harness_sites.harness.pi 类型错误，用默认值',
    '字段 gsv_server 类型错误，用默认值', '字段 share_page_text 类型错误，用默认值', '字段 plugins 类型错误，用默认值',
    '字段 components_index 不是 http(s) 地址，用默认值']);
  assert.deepEqual(parse(ASTER).warnings, []);
  const dir = mkdtempSync(join(tmpdir(), 'config-'));
  try {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...ASTER, mute: 'yes', support_dir: dir }));
    assert.equal(loadConfig(path).mute, false);
    await flushLogs();
    assert.match(readFileSync(join(dir, 'logs/companion.log'), 'utf8'), /companion: WARN config 字段 mute 类型错误，用默认值/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('services: an unknown field is ignored, a field of the wrong type takes its default, a record that does not hold is its default', () => {
  const c = parse({ ...ASTER, services: { tts: { mode: 'url', url: 'http://gpu:9888', host: 'x', cwd: 3 },
    llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1' } } });
  assert.deepEqual(c.services, { ...SERVICE_DEFAULTS, tts: { ...SERVICE_DEFAULTS.tts, mode: 'url', url: 'http://gpu:9888' } });
  assert.deepEqual(c.warnings, ['服务 tts 的 cwd 类型错误，用默认值', '服务 llm 没有命令，用默认值']);
});

test('a character library that is missing, not JSON or of another schema string starts the config', () => {
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    const load = (catalog: string) => {
      writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
      return loadConfig(path, 'mac');
    };
    const missing = load(join(dir, 'none', 'current.json'));
    assert.deepEqual([missing.characters, missing.character, missing.characterCatalog], [[], '', join(dir, 'none', 'current.json')]);
    assert.equal(missing.warnings.length, 1);
    const { catalog } = writeVulkanLibrary(dir);
    const doc = JSON.parse(readFileSync(catalog, 'utf8'));
    writeFileSync(catalog, JSON.stringify({ ...doc, schema: 'endfield-character-library/v2' }));
    assert.deepEqual(load(catalog).characters.map((c) => c.id), ['aster', 'birch', 'aide']);
    writeFileSync(catalog, '{');
    assert.deepEqual(load(catalog).characters, []);
  });
});

test('a catalog document skips bad and repeated entries, and an unknown default falls back to the first kept one', () => {
  const entry = (id: unknown, file: unknown = `packages/${String(id)}/character.json`) => ({ id, definition: { file } });
  assert.deepEqual(catalogDocumentFromObject({ default_character: 'gone', characters: [
    'text', entry('Bad-Id'), entry('aster', 7), entry('birch'), entry('birch', 'second'), { id: 'cedar' }, entry('aide')] }),
  { entries: [{ id: 'birch', definition: 'packages/birch/character.json' }, { id: 'aide', definition: 'packages/aide/character.json' }],
    defaultCharacter: 'birch' });
  assert.equal(catalogDocumentFromObject({ default_character: 'aide', characters: [entry('birch'), entry('aide')] }).defaultCharacter, 'aide');
  assert.deepEqual(catalogDocumentFromObject({ default_character: 'aster', characters: [entry(1)] }), { entries: [], defaultCharacter: null });
  for (const doc of [null, [], { characters: {} }]) {
    assert.throws(() => catalogDocumentFromObject(doc), (e) => e instanceof CatalogError && e.message.includes('unsupported_catalog_schema'));
  }
});

test('a character library the shell may not read starts the config without characters', { skip: process.platform === 'win32' ? 'file modes' : false }, () => {
  withTemp((dir) => {
    const { catalog } = writeVulkanLibrary(dir);
    chmodSync(catalog, 0);
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
    const config = loadConfig(path, 'mac');
    chmodSync(catalog, 0o644);
    assert.deepEqual([config.characters, config.character], [[], '']);
    assert.match(config.warnings[0]!, /EACCES/);
  });
});

test('a bad definition outside packages/<id>/<version>/, or a native bundle without a readable vulkan_frame, marks only its character damaged', () => {
  withTemp((dir) => {
    const { catalog } = writeVulkanLibrary(dir, ['aster', 'birch']);
    const library = dirname(catalog);
    const rewrite = (file: string, change: (doc: { schema: string; characters: Record<string, unknown>[] }) => void) => {
      const doc = JSON.parse(readFileSync(join(library, file), 'utf8'));
      change(doc);
      writeFileSync(join(library, file), JSON.stringify(doc));
    };
    writeFileSync(join(library, `packages/aide/${'a'.repeat(64)}/character.json`), '{');
    // Another schema string is read all the same.
    rewrite(`packages/aster/${'a'.repeat(64)}/runtime/bundle.json`, (doc) => { doc.schema = 'metal-native-character-bundle/v2'; });
    rewrite(`packages/birch/${'b'.repeat(64)}/runtime/bundle.json`, (doc) => { doc.characters[0]!.vulkan_frame = { file: 3 }; });
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ ...BASE, avatar_app: '/efw', character_catalog: catalog, support_dir: dir }));
    const windows = loadConfig(path, 'windows');
    assert.deepEqual([windows.characters.map((c) => [c.id, c.renderEnabled]), windows.damagedCharacters], [[['aster', true]], ['birch', 'aide']]);
  });
});

test('the missing-file error and its companion.log line', () => {
  assert.throws(() => loadConfig('/nonexistent/e1c/config.json'), { message: '找不到配置文件 /nonexistent/e1c/config.json' });
  assert.equal(configLogLine(new Error('缺少字段 python')), 'ERROR config 缺少字段 python');
});

test('defaults of Config', () => {
  const c = parse(ASTER);
  assert.equal(c.character, 'aster');
  assert.equal(c.supportDir, '/support');
  assert.equal(c.agentdStateDir, '/state');
  assert.equal(c.interactionPreset, 'balanced');
  assert.deepEqual(c.services, SERVICE_DEFAULTS);
  assert.deepEqual([c.shareAgentSessions, c.redactSensitive, c.proactiveSpeech], [false, true, true]);
  assert.deepEqual([c.sharePageText, c.shareTypedText, c.shareActions, c.mute], [false, false, false, false]);
  assert.equal(parse({ ...ASTER, share_actions: true }).shareActions, true);
  assert.equal(c.agentdLauncher, null);
  assert.equal(parse({ ...ASTER, interaction_preset: 'loud' }).interactionPreset, 'balanced');
  // No proxy unless config.json names one the settings page would take.
  assert.equal(c.proxyUrl, '');
  assert.equal(parse({ ...ASTER, proxy_url: 'http://127.0.0.1:7890' }).proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(parse({ ...ASTER, proxy_url: 'socks5://127.0.0.1:1080' }).proxyUrl, 'socks5://127.0.0.1:1080');
  assert.equal(parse({ ...ASTER, proxy_url: 'socks5h://proxy:1080/' }).proxyUrl, 'socks5h://proxy:1080');
  // Credentials belong in the OS secret store, not config.json: a proxy that carries them is no proxy.
  assert.equal(parse({ ...ASTER, proxy_url: 'http://u:p@proxy:8080' }).proxyUrl, '');
  assert.equal(parse({ ...ASTER, proxy_url: 'http://Proxy:8080/' }).proxyUrl, 'http://proxy:8080');
});

test('components_index is an http(s) address agentd takes', () => {
  assert.equal(parse(ASTER).componentsIndex, null);
  assert.equal(parse({ ...ASTER, components_index: 'http://127.0.0.1:8000/components-index.json' }).componentsIndex,
    'http://127.0.0.1:8000/components-index.json');
  assert.deepEqual(parse({ ...ASTER, components_index: 1 }).warnings, ['字段 components_index 类型错误，用默认值']);
  for (const url of ['https://cdn.example/i.json', 'http://localhost:8000/i.json', 'http://[::1]:8000/i.json']) {
    assert.equal(parse({ ...ASTER, components_index: url }).componentsIndex, url);
  }
  const remote = parse({ ...ASTER, components_index: 'http://example.com/i.json' });
  assert.deepEqual([remote.componentsIndex, remote.warnings], [null, ['字段 components_index 不是 https 地址，或本机的 http 地址，用默认值']]);
  for (const url of ['ftp://host/i.json', 'https://u:p@host/i.json', 'https://host/i.json?x=1', 'https://host/i.json#a', 'i.json']) {
    const c = parse({ ...ASTER, components_index: url });
    assert.deepEqual([c.componentsIndex, c.warnings], [null, ['字段 components_index 不是 http(s) 地址，用默认值']], url);
  }
});

test("the component store is components beside agentd's state dir: agentd's own default for the installed app's", () => {
  const mac = defaultDirs('darwin', {}, '/Users/a').agentdStateDir;
  assert.equal(componentStoreDir(mac, 'mac'), '/Users/a/Library/Application Support/AgenticComplex/components');
  const windows = defaultDirs('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a').agentdStateDir;
  assert.equal(componentStoreDir(windows, 'windows'), 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\components');
  assert.equal(componentStoreDir('/st/', 'mac'), '/components');
  assert.equal(componentStoreDir('/s/agentd-local.test', 'mac'), '/s/components');
});

test('services: an absent id or field is its default, unknown service ids are tolerated', () => {
  const c = parse({ ...ASTER, services: { voice: {}, motion: { mode: 'url', url: 'http://gpu:48830' } } });
  assert.deepEqual(c.services, { ...SERVICE_DEFAULTS, motion: { ...SERVICE_DEFAULTS.motion, mode: 'url', url: 'http://gpu:48830' } });
  const ssh = { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'me@gpu-box', start_script: '/opt/tts/ensure.sh', command: [], cwd: '' };
  const local = { mode: 'local', url: 'http://localhost:11434/v1', ssh_host: '', start_script: '', command: ['ollama', 'serve'], cwd: '/srv' };
  assert.deepEqual(parse({ ...ASTER, services: { tts: ssh, llm: local } }).services, { ...SERVICE_DEFAULTS, tts: ssh, llm: local });
});

test('services: a record that does not hold is its default, with its text as a warning', () => {
  const bad: [unknown, string][] = [
    [{ tts: 'ssh' }, '服务 tts 不是对象'],
    [{ tts: { mode: 'tunnel' } }, '服务 tts 的 mode 类型错误'],
    [{ tts: { mode: 'url', url: 'not a url' } }, '服务 tts 的地址无效'],
    [{ tts: { mode: 'url', url: 'file:///x' } }, '服务 tts 的地址无效'],
    [{ tts: { mode: 'ssh', url: 'http://gpu:9880', ssh_host: 'gpu' } }, '服务 tts 的地址要是本机地址并写端口'],
    [{ tts: { mode: 'ssh', url: 'http://127.0.0.1/tts', ssh_host: 'gpu' } }, '服务 tts 的地址要是本机地址并写端口'],
    [{ tts: { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: '-oProxyCommand=x' } },
      '服务 tts 的 SSH 主机无效：不能为空、不能以 - 开头，不能有空白或控制字符'],
    [{ tts: { mode: 'ssh', url: 'http://127.0.0.1:9880' } }, '服务 tts 的 SSH 主机无效：不能为空、不能以 - 开头，不能有空白或控制字符'],
    [{ llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1' } }, '服务 llm 没有命令'],
    [{ llm: { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['ollama', 1] } }, '服务 llm 没有命令'],
  ];
  for (const [services, message] of bad) {
    const c = parse({ ...ASTER, services });
    assert.deepEqual([c.services, c.warnings.at(-1)], [SERVICE_DEFAULTS, `${message}，用默认值`], JSON.stringify(services));
  }
  // Off checks only the field types.
  assert.equal(parse({ ...ASTER, services: { tts: { mode: 'off', url: '' } } }).services.tts.url, '');
});

test('the config path comes from --config, else the installed support dir; support_dir falls back to the installed one or the given one', () => {
  assert.equal(configPathFromArgs(['electron', '.', '--config', '/t/config.json']), '/t/config.json');
  assert.equal(configPathFromArgs(['electron', '.']), join(DEFAULT_SUPPORT_DIR, 'config.json'));
  assert.deepEqual({ supportDir: DEFAULT_SUPPORT_DIR, agentdStateDir: DEFAULT_AGENTD_STATE_DIR, webLogsDir: DEFAULT_WEB_LOGS_DIR }, defaultDirs());
  assert.equal(quitAfterFromArgs(['electron', '.', '--quit-after', '30']), 30);
  for (const bad of [[], ['--quit-after'], ['--quit-after', '0'], ['--quit-after', '601'], ['--quit-after', '1.5'], ['--quit-after', '-3']]) {
    assert.equal(quitAfterFromArgs(['electron', '.', ...bad]), null, bad.join(' '));
  }
  withTemp((dir) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, '{"support_dir": "/elsewhere"}');
    assert.equal(supportDirOf(path, DEFAULT_SUPPORT_DIR), '/elsewhere');
    writeFileSync(path, 'not json');
    assert.equal(supportDirOf(path, DEFAULT_SUPPORT_DIR), DEFAULT_SUPPORT_DIR);
    assert.equal(supportDirOf(path, dir), dir);
  });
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
  assert.deepEqual(windows, { supportDir: 'C:\\Users\\a\\AppData\\Roaming\\Agentic Complex',
    agentdStateDir: 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\agentd', webLogsDir: 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\Logs' });
  assert.equal(defaultDirs('win32', {}, 'C:\\Users\\a').webLogsDir, 'C:\\Users\\a\\AppData\\Local\\Agentic Complex\\Logs');
  assert.ok(!windows.agentdStateDir.toLowerCase().startsWith(`${windows.supportDir.toLowerCase()}\\`));
});

test("Windows's known folders: from the environment, each at its default place when unset or empty, as agentd's paths.py", () => {
  for (const env of [{}, { APPDATA: '', LOCALAPPDATA: '', SystemRoot: '', ProgramFiles: '' }]) {
    assert.deepEqual(windowsFolders(env, 'C:\\Users\\a'), { appData: 'C:\\Users\\a\\AppData\\Roaming', localAppData: 'C:\\Users\\a\\AppData\\Local',
      systemRoot: 'C:\\Windows', programFiles: 'C:\\Program Files' });
  }
  assert.deepEqual(windowsFolders({}, 'C:\\Users\\a'), { appData: 'C:\\Users\\a\\AppData\\Roaming', localAppData: 'C:\\Users\\a\\AppData\\Local',
    systemRoot: 'C:\\Windows', programFiles: 'C:\\Program Files' });
  assert.deepEqual(windowsFolders({ APPDATA: 'D:\\R', LOCALAPPDATA: 'D:\\L', SystemRoot: 'D:\\W', ProgramFiles: 'D:\\P' }, 'C:\\Users\\a'),
    { appData: 'D:\\R', localAppData: 'D:\\L', systemRoot: 'D:\\W', programFiles: 'D:\\P' });
});

test('missing config.character falls back to catalog default or first character', () => {
  const textOnly: Catalog = { characters: [{ id: 'a', name: 'A', renderEnabled: false }, { id: 'b', name: 'B', renderEnabled: false }],
    defaultCharacterID: 'b' };
  assert.equal(parse({ ...BASE, character: 'deleted', character_catalog: '/lib/current.json' }, ctx(textOnly)).character, 'b');
  assert.equal(parse({ ...ASTER, character: 'deleted' }).character, 'aster');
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

test('a service address agentd would refuse is refused: not http or https, with user information, a query or a fragment, or blank around it', () => {
  const urls = ['ws://127.0.0.1:9888', 'wss://127.0.0.1:9888', 'http://me:pw@127.0.0.1:9888', 'http://me@127.0.0.1:9888',
    'http://127.0.0.1:9888/?a=1', 'http://127.0.0.1:9888/#x', ' http://127.0.0.1:9888', 'http://127.0.0.1:9888\n'];
  for (const id of ['tts', 'motion', 'mocap', 'llm'] as const) {
    for (const url of urls) {
      assert.throws(() => serviceRecord(id, { ...SERVICE_DEFAULTS[id], mode: 'url', url }), (e) => e instanceof ServiceRecordError && e.field === 'url', `${id} ${url}`);
    }
  }
  assert.throws(() => serviceRecord('tts', { mode: 'ssh', url: 'http://127.0.0.1:9888 ', ssh_host: 'gpu' }), (e) => e instanceof ServiceRecordError && e.field === 'url');
  assert.equal(serviceRecord('motion', { ...SERVICE_DEFAULTS.motion, mode: 'url', url: 'https://gpu:48830/m' }).url, 'https://gpu:48830/m');
});
