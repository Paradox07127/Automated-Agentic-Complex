// A launch from the app bundle: distribution.json,
// the components, config.json in the support dir and the seed library; the character tools are a fake `run` port.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { rendererPreflight } from '../src/common/components.ts';
import { ConfigError, IDS } from '../src/common/config.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { nodePorts, packagedConfigPath, packagedContents, preparePackaged, webRoot } from '../src/main/packaged.ts';
import { helperExecutable } from '../src/main/platform/index.ts';
import { fakeTools, ID, packagedApp, temp, write } from './packaged-app.ts';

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
    hotkey_selection: 'control+option+s',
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
  // compose takes each characters. payload's package file and writes a stage named after the build.
  const { args } = tools.calls[0]!;
  assert.deepEqual(args.slice(args.indexOf('compose') + 1), ['--package', join(app.bundle, 'characters.fixture/payload/fixture-1.0.0.acchar'),
    '--default', 'fixture', '--output', join(app.support, '.characters-20261126.1')]);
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
  assert.deepEqual(rendererPreflight(loadConfig(launch.configPath, 'mac')), { kind: 'failed', reason: '未找到角色库：缺少 agentd 组件' });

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
    const app = packagedApp(join(temp(t), os), os);
    rmSync(join(app.bundle, broken), { recursive: true });
    await assert.rejects(() => preparePackaged(app.options, fakeTools().ports),
      (e) => e instanceof ConfigError && e.message === `界面组件无法加载（web-ui ${reason}）。请重新下载完整安装包；若使用便携版，请完整解压后再启动。`, os);
    assert.equal(existsSync(join(app.support, 'config.json')), false, os);
  }
});

test('a config.json that is no JSON object is moved to config.json.unreadable; the defaults take its place and the library stays', async (t) => {
  const app = packagedApp(temp(t)), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const library = readJSON(configPath).character_catalog;
  // An update keeps the library the user's characters were imported into.
  app.edit((d) => { d.buildVersion = '20261201.1'; });
  for (const [broken, aside] of [['{"mute": true,', `${configPath}.unreadable`], ['[]', `${configPath}.unreadable-2`]]) {
    write(configPath, broken);
    const launch = (await preparePackaged(app.options, tools.ports))!;
    assert.equal(launch.configSetAside, aside, broken);
    assert.equal(readFileSync(aside, 'utf8'), broken);
    const fresh = readJSON(configPath);
    assert.equal(fresh.mute, false, broken);
    assert.equal(fresh.character_catalog, library, broken);
  }
  // A second unreadable config keeps the first one set aside.
  assert.equal(readFileSync(`${configPath}.unreadable`, 'utf8'), '{"mute": true,');
  assert.equal(tools.calls.length, 1);
  assert.equal((await preparePackaged(app.options, tools.ports))!.configSetAside, null);
});

test('a launch that fails after finding config.json no JSON object leaves it in place; the next launch sets it aside and keeps the library', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const library = readJSON(configPath).character_catalog;
  app.edit((d) => { d.buildVersion = '20261201.1'; });
  write(configPath, '{"mute": tru');
  const webUI = join(app.bundle, 'web-ui'), away = join(root, 'web-ui');
  renameSync(webUI, away);
  await assert.rejects(() => preparePackaged(app.options, tools.ports), ConfigError);
  assert.equal(readFileSync(configPath, 'utf8'), '{"mute": tru');
  assert.equal(existsSync(`${configPath}.unreadable`), false);
  renameSync(away, webUI);
  const launch = (await preparePackaged(app.options, tools.ports))!;
  assert.equal(launch.configSetAside, `${configPath}.unreadable`);
  assert.equal(readFileSync(`${configPath}.unreadable`, 'utf8'), '{"mute": tru');
  assert.equal(readJSON(configPath).character_catalog, library);
  assert.equal(tools.calls.length, 1);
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

test('a library of the old package format is deleted and a new one seeded; one outside the app support dir stays on disk', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const configPath = (await preparePackaged(app.options, tools.ports))!.configPath;
  const seeded = readJSON(configPath).character_catalog;
  const v1 = JSON.stringify({ schema: 'endfield-character-library/v1', revision: 'abc', default_character: 'fixture',
    characters: [{ id: 'fixture', version: '1.0.0', package: 'packages/fixture/1.0.0' }] });
  const old = join(app.support, 'character-libraries', 'seed-20261202.1');
  write(join(old, 'current.json'), v1);
  write(join(old, 'packages/fixture/1.0.0/character.json'), '{}');
  rmSync(dirname(seeded as string), { recursive: true });
  write(configPath, JSON.stringify({ ...readJSON(configPath), character_catalog: join(old, 'current.json'), mute: true }));
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, seeded);
  assert.equal(readJSON(configPath).mute, true);
  assert.equal(existsSync(old), false);
  assert.equal(loadConfig(configPath, 'mac').character, 'fixture');

  const own = join(root, 'own-library');
  write(join(own, 'current.json'), v1);
  write(configPath, JSON.stringify({ ...readJSON(configPath), character_catalog: join(own, 'current.json') }));
  await preparePackaged(app.options, tools.ports);
  assert.equal(readJSON(configPath).character_catalog, seeded);
  assert.equal(existsSync(join(own, 'current.json')), true);
});

test('a config.json that is not JSON and cannot be copied aside stops the launch with its path and is left as it is',
  { skip: process.platform === 'win32' ? 'symlinks need a privilege on Windows' : false }, async (t) => {
  const root = temp(t), app = packagedApp(root), path = join(app.support, 'config.json');
  write(path, '{"mute": tru');
  // A dangling link: no file there, yet nothing can be created at its name.
  symlinkSync(join(root, 'nowhere'), join(app.support, 'config.json.unreadable'));
  await assert.rejects(() => preparePackaged(app.options, fakeTools().ports),
    (e) => e instanceof ConfigError && e.message === `配置文件不是有效的 JSON 格式，未作修改：${path}`);
  assert.equal(readFileSync(path, 'utf8'), '{"mute": tru');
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
  for (const change of [{ schema: 'endfield-distribution/v2' }, { layout: 'split' }, { id: 'Local' }, { port: 80 }, { buildVersion: 1 }, { buildVersion: '../x' }]) {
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
  assert.equal(helperExecutable('C:\\r\\app', 'win32', null), 'C:\\r\\.local\\build\\helper-windows\\ac-helper.exe');
});

test('a Windows portable directory: its shell exe beside resources and bin, the component Python run with -I -B, captures hide her', async (t) => {
  const app = packagedApp(temp(t), 'windows'), tools = fakeTools();
  assert.equal(packagedContents(app.resources), app.contents);
  const launch = (await preparePackaged(app.options, tools.ports))!;
  const saved = readJSON(launch.configPath);
  assert.equal('missing_components' in saved, false);
  assert.equal(saved.hide_on_screen_capture, true);
  assert.equal(saved.voice_hotkey, 'right_control');
  assert.equal(saved.avatar_app, app.contents);
  assert.equal(saved.avatar_executable, join(app.contents, 'bin', 'efw.exe'));
  assert.equal(saved.python, join(app.bundle, 'runtime.python/payload/python.exe'));
  assert.equal(launch.webRoot, join(app.bundle, 'web-ui/payload/ui'));
  const tool = join(app.bundle, 'agentd/payload/agentd/character_tool.py');
  assert.deepEqual(tools.calls[0]!.args.slice(0, 3), ['-I', '-B', tool]);
  assert.deepEqual(tools.pruneCalls, [{ file: saved.python, args: ['-I', '-B', tool, 'prune', '--catalog', saved.character_catalog] }]);
  await assert.rejects(() => preparePackaged({ ...app.options, platform: 'mac' }, tools.ports),
    (e) => e instanceof ConfigError && e.message === '组件无法使用：composition.lock.json lockInvalid');
});

test('the run port: stderr comes back without a log, both streams go to the log with one', async (t) => {
  const dir = temp(t), log = join(dir, 'tool.log');
  const script = 'process.stdout.write("out\\n"); process.stderr.write("err\\n"); process.exit(3)';
  assert.deepEqual(await nodePorts.run(process.execPath, ['-e', script]), { status: 3, stderr: 'err\n' });
  writeFileSync(log, 'before\n');
  assert.deepEqual(await nodePorts.run(process.execPath, ['-e', script], log), { status: 3, stderr: '' });
  // stdout passes through the shell, stderr goes to the log directly: their order may differ.
  const [before, ...rest] = readFileSync(log, 'utf8').split('\n');
  assert.deepEqual([before, ...rest.sort()], ['before', '', 'err', 'out']);
});
