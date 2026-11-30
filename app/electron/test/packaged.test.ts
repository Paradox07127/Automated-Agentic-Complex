// A launch from the app bundle: distribution.json,
// the components, config.json in the support dir and the seed library; the character tools are a fake `run` port.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { rendererPreflight } from '../src/common/components.ts';
import { ConfigError, IDS } from '../src/common/config.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { nodePorts, packagedConfigPath, packagedContents, type PackagedPorts, preparePackaged, webRoot } from '../src/main/packaged.ts';
import { helperExecutable } from '../src/main/platform/index.ts';
import { fakeTools, ID, packagedApp, sha256, temp, write } from './packaged-app.ts';

const posixModes = process.platform !== 'win32';

const readJSON = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

test('a portable app writes a fresh config from its components with the defaults and seeds the library once', async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools();
  const launch = (await preparePackaged(app.options, tools.ports))!;
  const configPath = join(app.support, 'config.json');
  assert.equal(launch.configPath, configPath);
  assert.equal(packagedConfigPath(app.resources, app.supportBase), configPath);
  const saved = readJSON(configPath);
  const seeded = join(app.support, 'character-libraries', 'seed-20261126.1');
  assert.deepEqual(saved, {
    agentd_port: 48810, characters: [],
    voice_hotkey: 'right_option', hotkey_quick_input: 'control+option+space', hotkey_look: 'control+option+l',
    hotkey_toggle_avatar: 'control+option+h', hotkey_click_through: 'control+option+p', hotkey_radial_menu: 'control+option+r',
    hotkey_selection: 'control+option+s', viewport: 'fullscreen',
    sense_input_counts: true,
    share_page_text: false, share_window_text: false, share_typed_text: false, share_actions: false, share_agent_sessions: false,
    share_screenshots: false,
    proactive_speech: true, mute: false,
    system_notifications: true, hide_on_screen_capture: true,
    character_catalog: join(seeded, 'current.json'),
    avatar_app: app.app,
    avatar_executable: join(app.contents, 'MacOS/AgenticComplexMetalAvatar'),
    agentd_dir: join(app.bundle, 'agentd/payload/agentd'),
    python: join(app.bundle, 'runtime.python/payload/bin/python3'),
    agentd_launcher: join(app.bundle, 'agentd/payload/agentd_launcher.py'),
    harness_sites: { 'harness.pi': join(app.bundle, 'harness.pi/payload') },
    support_dir: app.support, agentd_state_dir: join(dirname(app.options.agentdStateDir), `agentd-${ID}`),
  });
  assert.deepEqual(Object.keys(saved), Object.keys(saved).sort());
  assert.deepEqual(readJSON(join(seeded, 'distribution-seed.json')),
    { schema: 'endfield-distribution-seed/v1', seed_build: '20261126.1' });
  assert.deepEqual(tools.calls.map((c) => c.args.slice(1)), [['compose', '--package', join(app.bundle, 'characters.fixture/payload'),
    '--default', 'fixture', '--output', tools.calls[0]!.args.at(-1)!]]);
  assert.equal(tools.calls[0]!.tool, 'character_tool.py');
  assert.equal(dirname(tools.calls[0]!.args.at(-1)!), app.support);
  assert.deepEqual(readdirSync(app.support).filter((n) => n.startsWith('.characters-')), []);
  if (posixModes) {
    assert.equal(statSync(app.support).mode & 0o777, 0o700);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
  }
  assert.deepEqual(launch.composition.missing, {});
  assert.equal(launch.webRoot, join(app.bundle, 'web-ui/payload/ui'));
  assert.equal(webRoot(app.resources, launch), launch.webRoot);
  const config = loadConfig(configPath, 'mac');
  assert.equal(config.character, 'fixture');
  assert.equal(config.agentdLauncher, join(app.bundle, 'agentd/payload/agentd_launcher.py'));
  assert.equal(rendererPreflight(config), null);

  // The library is there: a broken python is not run again, and the unchanged config is not rewritten.
  const before = readFileSync(configPath, 'utf8');
  assert.equal((await preparePackaged(app.options, tools.ports))!.configPath, configPath);
  assert.equal(tools.calls.length, 1);
  assert.equal(readFileSync(configPath, 'utf8'), before);
});

test("each distribution id has its own agentd state dir; the app's own id keeps the default one", async (t) => {
  const root = temp(t), own = packagedApp(join(root, 'own')), other = packagedApp(join(root, 'other'));
  own.edit((d) => { d.id = IDS.appId; });
  const ownState = readJSON((await preparePackaged(own.options, fakeTools().ports))!.configPath).agentd_state_dir;
  const otherState = readJSON((await preparePackaged({ ...other.options, agentdStateDir: own.options.agentdStateDir }, fakeTools().ports))!.configPath)
    .agentd_state_dir;
  assert.equal(ownState, own.options.agentdStateDir);
  assert.equal(otherState, join(dirname(own.options.agentdStateDir), `agentd-${ID}`));
});

test('a split app imports the components beside it into the support dir and keeps them without the index', async (t) => {
  const root = temp(t), app = packagedApp(root, 'split'), tools = fakeTools();
  const installed = join(app.support, 'components');
  const launch = (await preparePackaged(app.options, tools.ports))!;
  const saved = readJSON(launch.configPath);
  const python = String(saved.python), agentd = String(saved.agentd_dir);
  assert.ok(python.startsWith(join(installed, 'runtime.python', '1-')), python);
  assert.ok(agentd.startsWith(join(installed, 'agentd', '1-')), agentd);
  assert.ok(String(saved.agentd_launcher).startsWith(join(installed, 'agentd', '1-')));
  assert.equal(saved.avatar_executable, join(app.contents, 'MacOS/AgenticComplexMetalAvatar'));
  assert.equal(launch.webRoot, join(app.bundle, 'web-ui/payload/ui'));
  assert.equal('missing_components' in saved, false);
  assert.ok(tools.calls[0]!.args[0]!.startsWith(join(installed, 'agentd', '1-')), tools.calls[0]!.args[0]);
  assert.ok(String(saved.character_catalog).startsWith(join(app.support, 'character-libraries/seed-')));

  rmSync(join(root, 'components'), { recursive: true });
  const again = readJSON((await preparePackaged(app.options, tools.ports))!.configPath);
  assert.equal(again.python, python);
  assert.equal(again.agentd_dir, agentd);
});

test('missing components: the config lists them with empty paths, a placeholder character until the seed library can be built', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const agentd = join(app.bundle, 'agentd/payload'), away = join(root, 'agentd-payload');
  renameSync(agentd, away);
  const launch = (await preparePackaged(app.options, tools.ports))!;
  const saved = readJSON(launch.configPath);
  assert.deepEqual(saved.missing_components, { agentd: 'componentMissing' });
  assert.deepEqual([saved.agentd_dir, saved.agentd_launcher], ['', '']);
  assert.equal(saved.python, join(app.bundle, 'runtime.python/payload/bin/python3'));
  assert.equal(saved.avatar_executable, join(app.contents, 'MacOS/AgenticComplexMetalAvatar'));
  assert.equal('character_catalog' in saved, false);
  assert.deepEqual(saved.character_library_missing, ['agentd']);
  assert.deepEqual(saved.characters, [{ id: 'fixture', name: 'fixture', avatar_app: app.app, avatar_args: [] }]);
  assert.deepEqual(tools.calls, []);
  await flushLogs();
  assert.match(readFileSync(join(app.support, 'logs/companion.log'), 'utf8'), /companion: seed library not built: agentd/);
  assert.deepEqual(rendererPreflight(loadConfig(launch.configPath, 'mac')), { kind: 'failed', reason: '没有角色库：缺 agentd 组件' });

  // Once agentd is back the library is built and the placeholder gives way to its roster.
  renameSync(away, agentd);
  const rebuilt = readJSON((await preparePackaged(app.options, tools.ports))!.configPath);
  assert.equal('character_library_missing' in rebuilt, false);
  assert.equal('missing_components' in rebuilt, false);
  const config = loadConfig(launch.configPath, 'mac');
  assert.deepEqual(config.characters.map((c) => [c.id, c.name]), [['fixture', '测试角色']]);
});

test('a packaged launch without its web-ui fails with the reason before config.json is written', async (t) => {
  for (const [os, broken, reason] of [['mac', 'web-ui', 'componentMissing'], ['windows', 'web-ui/payload/ui/main.html', 'entrypointMissing']] as const) {
    const app = packagedApp(join(temp(t), os), 'portable', os);
    rmSync(join(app.bundle, broken), { recursive: true });
    await assert.rejects(() => preparePackaged(app.options, fakeTools().ports),
      (e) => e instanceof ConfigError && e.message === `界面组件无法使用：web-ui ${reason}。请重新下载完整的安装包；便携版请完整解压后再打开。`, os);
    assert.equal(existsSync(join(app.support, 'config.json')), false, os);
  }
});

test('an existing config keeps the user settings, and a gone catalog is reseeded', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const seeded = readJSON(configPath).character_catalog;
  const gone = join(root, 'Deleted.app/Contents/Resources/characters/current.json');
  const own = { ...readJSON(configPath), character_catalog: gone, mute: true, hotkey_quick_input: '', model_preference: { custom: true },
    support_dir: join(root, 'own-support'), agentd_state_dir: join(root, 'own-state'), python: '/old/python', avatar_app: '/Old.app' };
  write(configPath, JSON.stringify(own));
  await preparePackaged(app.options, tools.ports);
  const after = readJSON(configPath);
  assert.equal(after.character_catalog, seeded);
  assert.equal(after.mute, true);
  assert.equal(after.hotkey_quick_input, '');
  assert.deepEqual(after.model_preference, { custom: true });
  assert.equal(after.support_dir, join(root, 'own-support'));
  assert.equal(after.agentd_state_dir, join(root, 'own-state'));
  assert.equal(after.python, join(app.bundle, 'runtime.python/payload/bin/python3'));
  assert.equal(after.avatar_app, app.app);
  await flushLogs();
  const log = readFileSync(join(root, 'own-support/logs/companion.log'), 'utf8');
  assert.equal(log.split(`ERROR config character_catalog missing: ${gone}`).length, 2, log);
  assert.equal(tools.calls.length, 1);
});

test('a new build migrates through distribution_seed.py and drops the superseded generation', async (t) => {
  const root = temp(t), app = packagedApp(root), seed = { version: '1' }, tools = fakeTools(seed);
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const first = String(readJSON(configPath).character_catalog), prior = sha256(readFileSync(first));
  seed.version = '2';
  app.edit((d) => { d.buildVersion = '20261127.1'; });
  await preparePackaged(app.options, tools.ports);
  const next = join(app.support, 'character-libraries', `seed-20261127.1-from-${prior.slice(0, 16)}`);
  assert.equal(readJSON(configPath).character_catalog, join(next, 'current.json'));
  const migrate = tools.calls.at(-1)!;
  assert.equal(migrate.tool, 'distribution_seed.py');
  assert.equal(migrate.log, join(app.support, 'seed-migration.log'));
  assert.deepEqual(migrate.args.slice(1), ['--seed-catalog', join(tools.calls.at(-2)!.args.at(-1)!, 'current.json'), '--seed-build', '20261127.1',
    '--existing-catalog', first, '--existing-sha256', prior, '--output', next,
    '--validate-with', join(app.contents, 'MacOS/AgenticComplexMetalAvatar')]);
  assert.deepEqual(readdirSync(join(app.support, 'character-libraries')), [basename(next)]);
  assert.deepEqual(readdirSync(app.support).filter((n) => n.startsWith('.characters-')), []);
});

test('a new build with the same catalog is another seed and takes the migration', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const first = String(readJSON(configPath).character_catalog), prior = sha256(readFileSync(first));
  app.edit((d) => { d.buildVersion = '20261127.1'; });
  await preparePackaged(app.options, tools.ports);
  assert.deepEqual(tools.calls.map((c) => c.tool), ['character_tool.py', 'character_tool.py', 'distribution_seed.py']);
  assert.equal(readJSON(configPath).character_catalog,
    join(app.support, 'character-libraries', `seed-20261127.1-from-${prior.slice(0, 16)}`, 'current.json'));
});

test('the same build with another composed catalog is the same seed: nothing is composed or migrated', async (t) => {
  const root = temp(t), app = packagedApp(root), seed = { version: '1' }, tools = fakeTools(seed);
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const first = readJSON(configPath).character_catalog;
  seed.version = '2';
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, first);
  assert.equal(tools.calls.length, 1);
});

test('a changed seed with a seed component missing keeps the existing library until a launch that has them all', async (t) => {
  const root = temp(t), app = packagedApp(root), seed = { version: '1' }, tools = fakeTools(seed);
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const first = String(readJSON(configPath).character_catalog);
  seed.version = '2';
  app.edit((d) => { d.buildVersion = '20261127.1'; });
  const agentd = join(app.bundle, 'agentd/payload'), away = join(root, 'agentd-payload');
  renameSync(agentd, away);
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, first);
  assert.equal(tools.calls.length, 1);
  await flushLogs();
  assert.match(readFileSync(join(app.support, 'logs/companion.log'), 'utf8'), /companion: seed migration deferred: agentd/);
  renameSync(away, agentd);
  await preparePackaged(app.options, tools.ports);
  assert.notEqual(readJSON(configPath).character_catalog, first);
  assert.equal(tools.calls.at(-1)!.tool, 'distribution_seed.py');
});

/** `dir` as a library after an upgrade of `a` from 1.0.0: current.json names only `packages/a/1.0.1`, the rest is superseded. */
function upgradedLibrary(dir: string): void {
  write(join(dir, 'current.json'), JSON.stringify({ schema: 'endfield-character-library/v1', default_character: 'a', revision: 'r1',
    native_bundle: { file: 'native-cur.json' }, characters: [{ id: 'a', definition: { file: `packages/a/1.0.1/character.json` } }] }));
  write(join(dir, `packages/a/1.0.1/character.json`), JSON.stringify({ id: 'a', display: { name: { 'zh-Hans': '甲' } } }));
  // .import-, .install- and .replaced-: the temporary directories of an import that did not finish.
  for (const path of ['packages/a/1.0.0/character.json', 'packages/gone/1.0.0/character.json',
    'native-old.json', 'native-cur.json', 'outfit-imports/a/imports.json', '.import-k2/character.json', '.install-p1/runtime/a.bin',
    '.replaced-q3/package/character.json']) write(join(dir, path), '{}');
}

test('a launch drops the package directories and native bundles its own library current.json no longer names', async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const seeded = dirname(String(readJSON(configPath).character_catalog));
  upgradedLibrary(seeded);
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, join(seeded, 'current.json'));
  assert.deepEqual(readdirSync(join(seeded, 'packages')), ['a']);
  assert.deepEqual(readdirSync(join(seeded, 'packages/a')), ['1.0.1']);
  assert.deepEqual(readdirSync(seeded).sort(),
    ['current.json', 'distribution-seed.json', 'native-cur.json', 'outfit-imports', 'packages']);
  assert.ok(existsSync(join(seeded, 'outfit-imports/a/imports.json')));
});

test('a leftover the launch cannot remove is logged and left; the launch goes on', { skip: posixModes ? false : 'file modes' }, async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const seeded = dirname(String(readJSON(configPath).character_catalog));
  upgradedLibrary(seeded);
  // Its entry cannot be unlinked, as a file another process holds open on Windows.
  chmodSync(join(seeded, '.import-k2'), 0o500);
  try {
    await preparePackaged(app.options, tools.ports);
  } finally {
    chmodSync(join(seeded, '.import-k2'), 0o700);
  }
  assert.deepEqual(readdirSync(seeded).sort(),
    ['.import-k2', 'current.json', 'distribution-seed.json', 'native-cur.json', 'outfit-imports', 'packages']);
  await flushLogs();
  assert.match(readFileSync(join(app.support, 'logs/companion.log'), 'utf8'), /library prune left .*\.import-k2/);
});

test('a launch removes nothing through a linked package directory or a linked library', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const seeded = dirname(String(readJSON(configPath).character_catalog)), kept = '1.0.1';
  upgradedLibrary(seeded);
  const linkedPackage = join(root, 'linked-package');
  write(join(linkedPackage, 'photos/keep.txt'), 'mine');
  renameSync(join(seeded, 'packages/a', kept), join(linkedPackage, kept));
  rmSync(join(seeded, 'packages/a'), { recursive: true });
  symlinkSync(linkedPackage, join(seeded, 'packages/a'), 'junction');
  await preparePackaged(app.options, tools.ports);
  assert.deepEqual(readdirSync(linkedPackage).sort(), [kept, 'photos'], 'the directory behind the link keeps its unrelated directory');
  assert.deepEqual(readdirSync(join(seeded, 'packages')), ['a'], 'the rest of the library is still pruned');

  const linkedLibrary = join(root, 'linked-library');
  rmSync(join(seeded, 'packages/a'));
  renameSync(linkedPackage, join(seeded, 'packages/a'));
  renameSync(seeded, linkedLibrary);
  symlinkSync(linkedLibrary, seeded, 'junction');
  write(join(linkedLibrary, 'packages/gone/1.0.0/keep.txt'), 'mine');
  await preparePackaged(app.options, tools.ports);
  assert.ok(existsSync(join(linkedLibrary, 'packages/gone/1.0.0/keep.txt')), 'a linked library is not pruned');
  assert.deepEqual(readdirSync(join(linkedLibrary, 'packages/a')).sort(), [kept, 'photos']);
});

test('a launch leaves a user catalog outside the support dir alone', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const own = join(root, 'own-library');
  upgradedLibrary(own);
  write(join(own, 'distribution-seed.json'), readFileSync(join(dirname(String(readJSON(configPath).character_catalog)), 'distribution-seed.json'), 'utf8'));
  write(configPath, JSON.stringify({ ...readJSON(configPath), character_catalog: join(own, 'current.json') }));
  const before = readdirSync(own, { recursive: true }).map(String).sort();
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, join(own, 'current.json'));
  assert.deepEqual(readdirSync(own, { recursive: true }).map(String).sort(), before);
});

test('a failing seed compose fails before any config or library is written', async (t) => {
  const app = packagedApp(temp(t));
  const failing: PackagedPorts = { run: async () => ({ status: 1, stderr: 'no package' }) };
  await assert.rejects(() => preparePackaged(app.options, failing), (e) => e instanceof ConfigError && e.message === '发行角色库合成失败：no package');
  assert.equal(existsSync(join(app.support, 'config.json')), false);
  assert.equal(existsSync(join(app.support, 'character-libraries')), false);
});

test('without distribution.json (the repo) nothing is prepared; another schema is refused', async (t) => {
  const root = temp(t), resources = join(root, 'Electron.app/Contents/Resources');
  mkdirSync(resources, { recursive: true });
  assert.equal(await preparePackaged({ resources, supportBase: join(root, 'support'), agentdStateDir: join(root, 's'), platform: 'mac' },
    fakeTools().ports), null);
  assert.equal(packagedConfigPath(resources, join(root, 'support')), null);
  assert.equal(packagedContents(resources), null);
  assert.equal(webRoot(resources, null), null);
  assert.equal(existsSync(join(root, 'support')), false);

  const app = packagedApp(join(root, 'v2'));
  assert.equal(packagedContents(app.resources), app.contents);
  // A `--config` launch of the app still serves its bundled web-ui.
  assert.equal(webRoot(app.resources, null), join(app.bundle, 'web-ui/payload/ui'));
  for (const change of [{ schema: 'endfield-distribution/v2' }, { layout: 'flat' }, { id: 'Local' }, { port: 80 }, { buildVersion: 1 }, { buildVersion: '../x' }]) {
    app.edit((d) => Object.assign(d, { schema: 'endfield-distribution/v3', layout: 'portable', id: ID, port: 48810, buildVersion: '1' }, change));
    assert.throws(() => packagedConfigPath(app.resources, app.supportBase), (e) => e instanceof ConfigError && e.message === '无效的发行配置',
      JSON.stringify(change));
    await assert.rejects(() => preparePackaged(app.options, fakeTools().ports), ConfigError, JSON.stringify(change));
  }
});

test('the helper of a packaged app is its Contents/MacOS/ac-helper; the repo keeps the build output', () => {
  assert.equal(helperExecutable('/r/app', 'darwin', '/A.app/Contents'), '/A.app/Contents/MacOS/ac-helper');
  assert.equal(helperExecutable('/r/app', 'darwin', null), '/r/app/helpers/mac/.build/release/ac-helper');
  assert.equal(helperExecutable('C:\\r\\app', 'win32', 'C:\\AC'), 'C:\\AC\\bin\\ac-helper.exe');
});

test('a Windows portable directory: its shell exe beside resources and bin, the component Python run with -I -B, captures show her, no split layout', async (t) => {
  const app = packagedApp(temp(t), 'portable', 'windows'), tools = fakeTools();
  assert.equal(packagedContents(app.resources), app.contents);
  const launch = (await preparePackaged(app.options, tools.ports))!;
  const saved = readJSON(launch.configPath);
  assert.equal('missing_components' in saved, false);
  assert.equal(saved.hide_on_screen_capture, false);
  assert.equal(saved.avatar_app, app.contents);
  assert.equal(saved.avatar_executable, join(app.contents, 'bin', 'efw.exe'));
  assert.equal(saved.python, join(app.bundle, 'runtime.python/payload/python.exe'));
  assert.equal(launch.webRoot, join(app.bundle, 'web-ui/payload/ui'));
  assert.deepEqual(tools.calls[0]!.args.slice(0, 3), ['-I', '-B', join(app.bundle, 'agentd/payload/agentd/character_tool.py')]);
  await assert.rejects(() => preparePackaged({ ...app.options, platform: 'mac' }, tools.ports),
    (e) => e instanceof ConfigError && e.message === '组件无法使用：composition.lock.json lockInvalid');
  app.edit((d) => { d.layout = 'split'; });
  await assert.rejects(() => preparePackaged(app.options, tools.ports), (e) => e instanceof ConfigError && e.message === '无效的发行配置');
});

test('on Windows a seed whose rendered character lacks its native bundle fails before config.json is written', async (t) => {
  const app = packagedApp(temp(t), 'portable', 'windows'), tools = fakeTools();
  // Only character.json now asks for a renderer.
  const ports: PackagedPorts = {
    async run(file, args, log) {
      const r = await tools.ports.run(file, args, log);
      write(join(args[args.indexOf('--output') + 1]!, 'packages/fixture/character.json'), JSON.stringify({ id: 'fixture', components: { render: {} } }));
      return r;
    },
  };
  await assert.rejects(() => preparePackaged(app.options, ports), (e) => e instanceof ConfigError && e.message === '角色目录无效：missing_base_component');
  assert.equal(existsSync(join(app.support, 'config.json')), false);
  assert.equal(existsSync(join(app.support, 'character-libraries')), false);
});

test('the run port: stderr comes back without a log, both streams go to the log with one', async (t) => {
  const dir = temp(t), log = join(dir, 'tool.log');
  const script = 'process.stdout.write("out\\n"); process.stderr.write("err\\n"); process.exit(3)';
  assert.deepEqual(await nodePorts.run(process.execPath, ['-e', script]), { status: 3, stderr: 'err\n' });
  writeFileSync(log, 'before\n');
  assert.deepEqual(await nodePorts.run(process.execPath, ['-e', script], log), { status: 3, stderr: '' });
  // stdout passes through the shell for its progress lines, stderr goes to the log directly: their order may differ.
  const [before, ...rest] = readFileSync(log, 'utf8').split('\n');
  assert.deepEqual([before, ...rest.sort()], ['before', '', 'err', 'out']);
});
