// A launch from the app bundle: distribution.json,
// the components, config.json in the support dir and the seed library; the character tools are a fake `run` port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { App } from 'electron';
import { rendererPreflight } from '../src/common/components.ts';
import { ConfigError, IDS } from '../src/common/config.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { nodePorts, packagedConfigPath, packagedContents, preparePackaged, settingsDefaulted, webRoot } from '../src/main/packaged.ts';
import { forgetLoginItem, openAtLogin } from '../src/main/platform/index.ts';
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
    share_screenshots: false, share_background_screenshots: false,
    proactive_speech: true, mute: false,
    system_notifications: true, hide_on_screen_capture: true, settings_defaulted: true,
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

test('a packaged launch without its web-ui fails with the reason before config.json is written', async (t) => {
  for (const [os, broken, reason] of [['mac', 'web-ui', 'componentMissing'], ['windows', 'web-ui/payload/ui/main.html', 'entrypointMissing']] as const) {
    const app = packagedApp(join(temp(t), os), os);
    rmSync(join(app.bundle, broken), { recursive: true });
    await assert.rejects(() => preparePackaged(app.options, fakeTools().ports),
      (e) => e instanceof ConfigError && e.message === `界面组件无法加载（web-ui ${reason}）。请重新下载完整安装包；若使用便携版，请完整解压后再启动。`, os);
    assert.equal(existsSync(join(app.support, 'config.json')), false, os);
  }
});

test('the first launch gets its library while another process still holds a file of it, as a virus scanner does',
  { skip: posixModes && 'only Windows refuses to rename a directory with an open file' }, async (t) => {
    const app = packagedApp(temp(t)), tools = fakeTools();
    const launch = await preparePackaged(app.options, { run: async (file, args) => {
      const done = await tools.ports.run(file, args);
      if (args.includes('compose')) {
        const held = join(args[args.indexOf('--output') + 1]!, 'current.json');
        const scanner = spawn(process.execPath, ['-e', `require('node:fs').openSync(${JSON.stringify(held)}, 'r'); console.log('open'); setTimeout(() => {}, 150)`],
          { stdio: ['ignore', 'pipe', 'inherit'] });
        await once(scanner.stdout, 'data');
      }
      return done;
    } });
    assert.equal(existsSync(String(readJSON(launch!.configPath).character_catalog)), true);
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
  assert.equal(settingsDefaulted(configPath), true);
  assert.equal(readFileSync(`${configPath}.unreadable`, 'utf8'), '{"mute": tru');
  assert.equal(readJSON(configPath).character_catalog, library);
  assert.equal(tools.calls.length, 1);
  await preparePackaged(app.options, tools.ports);
  assert.equal(settingsDefaulted(configPath), true);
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

test('a config.json that is not JSON and cannot be copied aside stops the launch with its path and is left as it is', async (t) => {
  const root = temp(t), app = packagedApp(root), path = join(app.support, 'config.json');
  write(path, '{"mute": tru');
  // A dangling link: no file there, yet nothing can be created at its name.
  symlinkSync(join(root, 'nowhere'), join(app.support, 'config.json.unreadable'), 'junction');
  await assert.rejects(() => preparePackaged(app.options, fakeTools().ports),
    (e) => e instanceof ConfigError && e.message === `配置文件不是有效的 JSON 格式，未作修改：${path}`);
  assert.equal(readFileSync(path, 'utf8'), '{"mute": tru');
});

test('a Windows portable directory: its shell exe beside resources and bin, the component Python run with -I -B in UTF-8 mode, captures hide her', async (t) => {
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
  assert.deepEqual(tools.calls[0]!.args.slice(0, 5), ['-I', '-B', '-X', 'utf8', tool]);
  assert.deepEqual(tools.pruneCalls, [{ file: saved.python, args: ['-I', '-B', '-X', 'utf8', tool, 'prune', '--catalog', saved.character_catalog] }]);
  await assert.rejects(() => preparePackaged({ ...app.options, platform: 'mac' }, tools.ports),
    (e) => e instanceof ConfigError && e.message === '组件无法使用：composition.lock.json lockInvalid');
});

test('start at login reads off on Windows when the user disabled it under Startup apps; macOS reads openAtLogin alone', () => {
  const loginItems = (byPath: Record<string, [boolean, boolean]>) => ({
    getLoginItemSettings: (options?: { path?: string }) => {
      const [openAtLogin, executableWillLaunchAtLogin] = byPath[options?.path ?? ''] ?? [false, false];
      return { openAtLogin, executableWillLaunchAtLogin } as ReturnType<App['getLoginItemSettings']>;
    },
  });
  const launcher = 'C:\\Users\\u\\AppData\\Local\\AgenticComplex\\Agentic Complex.exe';
  assert.equal(openAtLogin(loginItems({ [launcher]: [true, false] }), false, launcher, false, 'windows'), false);
  assert.equal(openAtLogin(loginItems({ '': [true, false] }), false, launcher, false, 'windows'), false);
  assert.equal(openAtLogin(loginItems({ [launcher]: [true, true] }), false, launcher, false, 'windows'), true);
  assert.equal(openAtLogin(loginItems({ '': [true, true] }), false, launcher, false, 'windows'), true);
  assert.equal(openAtLogin(loginItems({ '': [true, false] }), true, null, false, 'mac'), true);
  assert.equal(openAtLogin(loginItems({ '': [false, false] }), true, null, false, 'mac'), false);
});

test('the uninstall hook drops the login item under the app id the running app wrote it with', () => {
  // Electron names the Run value after the app id at the time of the call: the fake app does the same.
  let id = 'electron.app.Agentic Complex';
  const names: string[] = [];
  const app = {
    setAppUserModelId: (value: string) => { id = value; },
    setLoginItemSettings: () => { names.push(id); },
  };
  forgetLoginItem(app, 'C:\\Users\\u\\AppData\\Local\\AgenticComplex\\Agentic Complex.exe', 'windows');
  assert.deepEqual(names, [IDS.appId]);
});

test('a seed tool that hangs past its limit is ended, so the launch goes on', { timeout: 10_000 }, async () => {
  const result = await nodePorts.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 300);
  assert.equal(result.status, null);
});

test('the defaults a launch wrote for a missing config.json stay the shell\'s at later launches until a save drops their mark', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const { configPath } = (await preparePackaged(app.options, tools.ports))!;
  assert.equal(settingsDefaulted(configPath), true);
  await preparePackaged(app.options, tools.ports);
  assert.equal(settingsDefaulted(configPath), true);
  const { settings_defaulted: _, ...saved } = readJSON(configPath);
  write(configPath, JSON.stringify({ ...saved, share_page_text: false }));
  await preparePackaged(app.options, tools.ports);
  assert.equal(settingsDefaulted(configPath), false);
  rmSync(configPath);
  await preparePackaged(app.options, tools.ports);
  assert.equal(settingsDefaulted(configPath), true);
});
