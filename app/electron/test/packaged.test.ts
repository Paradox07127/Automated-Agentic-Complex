// A launch from the app bundle (src/main/packaged.ts): config.json in the support dir and the seed library; the character
// tools are a fake `run` port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { rendererPreflight } from '../src/common/components.ts';
import { ConfigError, IDS } from '../src/common/config.ts';
import { loadConfig } from '../src/main/config.ts';
import { nodePorts, packagedConfigPath, preparePackaged, settingsDefaulted } from '../src/main/packaged.ts';
import { fakeTools, packagedApp, temp } from './packaged-app.ts';

const readJSON = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

for (const os of ['mac', 'windows'] as const) {
  test(`${os}: the first launch starts with nothing shared and its seed character, readable by the user alone; the next keeps the files`, async (t) => {
    const app = packagedApp(temp(t), os), tools = fakeTools();
    mkdirSync(app.support, { recursive: true, mode: 0o755 });
    const { configPath, webRoot } = (await preparePackaged(app.options, tools.ports))!;
    assert.equal(packagedConfigPath(app.resources, app.supportBase), configPath);
    const saved = readJSON(configPath);
    for (const [key, value] of Object.entries(saved)) if (key.startsWith('share_')) assert.equal(value, false, key);
    assert.equal(settingsDefaulted(configPath), true);
    if (process.platform !== 'win32') assert.deepEqual([statSync(app.support).mode & 0o777, statSync(configPath).mode & 0o777], [0o700, 0o600]);
    const config = loadConfig(configPath, os);
    assert.deepEqual([config.character, rendererPreflight(config)], ['fixture', null]);
    for (const path of [config.python, config.agentdDir, config.agentdLauncher!, config.avatarExecutable!, join(webRoot, 'main.html')]) assert.ok(existsSync(path), path);
    await preparePackaged(app.options, tools.ports);
    assert.deepEqual([readJSON(configPath), tools.composed], [saved, 1]);
  });
}

test('the first launch gets its library while another process still holds a file of it, as a virus scanner does',
  { skip: process.platform !== 'win32' && 'only Windows refuses to rename a directory with an open file' }, async (t) => {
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

test('a build under another id keeps its data apart from the app\'s own', async (t) => {
  const own = packagedApp(join(temp(t), 'own')), other = packagedApp(join(temp(t), 'other')), state = own.options.agentdStateDir;
  own.edit((d) => { d.id = IDS.appId; });
  const stateDir = async (app: typeof own) =>
    readJSON((await preparePackaged({ ...app.options, agentdStateDir: state }, fakeTools().ports))!.configPath).agentd_state_dir;
  assert.deepEqual([await stateDir(own), await stateDir(other)], [state, join(dirname(state), `agentd-${basename(other.support)}`)]);
});

test('a config.json that is no JSON is replaced only by a launch that works, which keeps a copy and her library', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const { configPath } = (await preparePackaged(app.options, tools.ports))!, library = readJSON(configPath).character_catalog;
  app.edit((d) => { d.buildVersion = '20261201.1'; });
  const text = '{"mute": tru', copy = `${configPath}.unreadable`, webUI = join(app.bundle, 'web-ui');
  writeFileSync(configPath, text);
  const fails = async () => {
    await assert.rejects(() => preparePackaged(app.options, tools.ports), ConfigError);
    assert.equal(readFileSync(configPath, 'utf8'), text);
  };
  renameSync(webUI, join(root, 'web-ui'));
  await fails();
  renameSync(join(root, 'web-ui'), webUI);
  // A dangling link: no file there, yet nothing can be created at its name.
  symlinkSync(join(root, 'nowhere'), copy, 'junction');
  await fails();
  rmSync(copy);
  assert.equal((await preparePackaged(app.options, tools.ports))!.configSetAside, copy);
  assert.equal(readFileSync(copy, 'utf8'), text);
  assert.deepEqual([readJSON(configPath).character_catalog, tools.composed], [library, 1]);
});

test('an update keeps the user\'s settings and folders and points the rest at the new app', async (t) => {
  const root = temp(t), app = packagedApp(root), tools = fakeTools();
  const { configPath } = (await preparePackaged(app.options, tools.ports))!, { settings_defaulted: _, ...first } = readJSON(configPath);
  const own = { mute: true, share_page_text: true, model_preference: { custom: true }, support_dir: join(root, 'own-support'), agentd_state_dir: join(root, 'own-state') };
  writeFileSync(configPath, JSON.stringify({ ...first, ...own, python: '/old/python', avatar_app: '/Old.app', character_catalog: join(root, 'Deleted.app/current.json') }));
  await preparePackaged(app.options, tools.ports);
  assert.deepEqual(readJSON(configPath), { ...first, ...own });
});

test('a seed tool that hangs past its limit is ended, so the launch goes on', { timeout: 10_000 }, async () => {
  assert.equal((await nodePorts.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 300)).status, null);
});
