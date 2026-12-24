// A launch from the app bundle (src/main/packaged.ts): config.json in the support dir and the first character library.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, IDS } from '../src/common/config.ts';
import { current, ROWS, settingValues } from '../src/common/settings.ts';
import { touchSettings } from '../src/common/c3.ts';
import { loadConfig } from '../src/main/config.ts';
import { nodePorts, packagedConfigPath, type PackagedPorts, preparePackaged, settingsDefaulted } from '../src/main/packaged.ts';
import { packagedApp, temp } from './packaged-app.ts';

const readJSON = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

/** The library's tool never runs. */
const NO_TOOL: PackagedPorts = { run: async () => { throw new Error('a program ran'); } };

for (const os of ['mac', 'windows'] as const) {
  test(`${os}: the first launch has an empty library and every setting at its default, readable by the user alone; the next keeps the files`, async (t) => {
    const app = packagedApp(temp(t), os);
    mkdirSync(app.support, { recursive: true, mode: 0o755 });
    const { configPath, webRoot, composition } = (await preparePackaged(app.options, NO_TOOL))!;
    assert.equal(packagedConfigPath(app.resources, app.supportBase), configPath);
    const saved = readJSON(configPath), { values } = current(settingValues(saved), null, os);
    for (const row of ROWS) assert.deepEqual(values[row.key], row.key.startsWith('share_') ? false : current({}, null, os).values[row.key], row.key);
    assert.equal(settingsDefaulted(configPath), true);
    if (process.platform !== 'win32') assert.deepEqual([statSync(app.support).mode & 0o777, statSync(configPath).mode & 0o777], [0o700, 0o600]);
    const config = loadConfig(configPath, os, composition.paths);
    assert.deepEqual([config.characters, config.character], [[], '']);
    for (const path of [config.python, config.agentdDir, config.avatarExecutable!, join(webRoot, 'main.html')]) assert.ok(existsSync(path), path);
    const library = join(dirname(config.characterCatalog!), 'packages', 'one'), catalog = readFileSync(config.characterCatalog!, 'utf8');
    mkdirSync(library, { recursive: true });
    await preparePackaged(app.options, NO_TOOL);
    assert.deepEqual([readJSON(configPath), readFileSync(config.characterCatalog!, 'utf8'), existsSync(library)], [saved, catalog, true]);
  });
}

test('a library that lost its catalog gets no empty one, by which its characters would be deleted', async (t) => {
  const app = packagedApp(temp(t));
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, catalog = String(readJSON(configPath).character_catalog);
  mkdirSync(join(dirname(catalog), 'packages', 'aster'), { recursive: true });
  rmSync(catalog);
  await preparePackaged(app.options, NO_TOOL);
  assert.equal(existsSync(catalog), false);
});

test('an import that was stopped is put right before anything reads the library', async (t) => {
  const app = packagedApp(temp(t)), ran: string[][] = [];
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, catalog = String(readJSON(configPath).character_catalog);
  mkdirSync(join(dirname(catalog), 'user', 'aster', '.import-x1.tmp', 'overlay'), { recursive: true });
  await preparePackaged(app.options, { run: async (_file, args) => { ran.push(args.slice(-3)); return { status: 0, stderr: '' }; } });
  assert.deepEqual(ran, [['prune', '--catalog', catalog]]);
});

test('the rows an earlier release wrote are completed before the renderer is chosen by them', async (t) => {
  const app = packagedApp(temp(t)), ran: string[][] = [];
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, catalog = String(readJSON(configPath).character_catalog);
  const row = { id: 'aster', version: '1.0.0', package: 'packages/aster/1.0.0.acchar' }, doc = readJSON(catalog);
  for (const rows of [[row], [{ ...row, render: true }]]) {
    writeFileSync(catalog, JSON.stringify({ ...doc, characters: rows }));
    await preparePackaged(app.options, { run: async (_file, args) => { ran.push(args.slice(-3)); return { status: 0, stderr: '' }; } });
  }
  assert.deepEqual(ran, [['prune', '--catalog', catalog]]);
});

test('a build under another id keeps its data apart from the app\'s own', async (t) => {
  const own = packagedApp(join(temp(t), 'own')), other = packagedApp(join(temp(t), 'other')), state = own.options.agentdStateDir;
  own.edit((d) => { d.id = IDS.appId; });
  const stateDir = async (app: typeof own) =>
    readJSON((await preparePackaged({ ...app.options, agentdStateDir: state }, NO_TOOL))!.configPath).agentd_state_dir;
  assert.deepEqual([await stateDir(own), await stateDir(other)], [state, join(dirname(state), `agentd-${basename(other.support)}`)]);
});

test('a config.json that is no JSON is replaced only by a launch that works, which keeps a copy and her library', async (t) => {
  const root = temp(t), app = packagedApp(root);
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, library = readJSON(configPath).character_catalog;
  app.edit((d) => { d.buildVersion = '20261201.1'; });
  const text = '{"mute": tru', copy = `${configPath}.unreadable`, webUI = join(app.bundle, 'web-ui');
  writeFileSync(configPath, text);
  const fails = async () => {
    await assert.rejects(() => preparePackaged(app.options, NO_TOOL), ConfigError);
    assert.equal(readFileSync(configPath, 'utf8'), text);
  };
  renameSync(webUI, join(root, 'web-ui'));
  await fails();
  renameSync(join(root, 'web-ui'), webUI);
  mkdirSync(copy);
  await fails();
  rmSync(copy, { recursive: true });
  writeFileSync(copy, 'an earlier one');
  assert.equal((await preparePackaged(app.options, NO_TOOL))!.configSetAside, copy);
  assert.equal(readFileSync(copy, 'utf8'), text);
  // The choice in the damaged file is lost, and may have been to keep her off the web.
  assert.deepEqual([readJSON(configPath).character_catalog, readJSON(configPath).web_access], [library, 'off']);
});

test('a config.json without agentd_port, or with one of the wrong type, still opens the app\'s pages, says why and loads once it is put right', async (t) => {
  const app = packagedApp(temp(t)), { configPath } = (await preparePackaged(app.options, NO_TOOL))!, saved = { ...readJSON(configPath), mute: true };
  for (const agentd_port of [undefined, '48810']) {
    writeFileSync(configPath, JSON.stringify({ ...saved, agentd_port }));
    const { webRoot, composition, configSetAside } = (await preparePackaged(app.options, NO_TOOL))!;
    assert.deepEqual([existsSync(join(webRoot, 'main.html')), configSetAside], [true, null]);
    assert.throws(() => loadConfig(configPath, 'mac', composition.paths), (e) => e instanceof ConfigError && e.message.includes('agentd_port'));
    writeFileSync(configPath, JSON.stringify({ ...readJSON(configPath), agentd_port: 48810 }));
    assert.equal(loadConfig(configPath, 'mac', composition.paths).agentdPort, 48810);
    assert.deepEqual(readJSON(configPath), { ...saved, agentd_port: 48810 });
  }
});

test('an update keeps the user\'s settings and folders, and carries over what an earlier version wrote', async (t) => {
  const root = temp(t), app = packagedApp(root);
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, { settings_defaulted: _, ...first } = readJSON(configPath);
  const own = { mute: true, share_typed_text: true, model_preference: { custom: true }, support_dir: join(root, 'own-support'), agentd_state_dir: join(root, 'own-state') };
  writeFileSync(configPath, JSON.stringify({ ...first, ...own, interaction_preset: 'quiet', render_camera_auto_closeup: 'session', python: '/old/python', avatar_app: '/Old.app', missing_components: { renderer: 'componentMissing' }, character_catalog: join(root, 'Deleted.app/current.json') }));
  await preparePackaged(app.options, NO_TOOL);
  assert.deepEqual(readJSON(configPath), { ...first, ...own, interaction_preset: 'balanced', proactive_speech: false, render_camera_auto_closeup: 'events' });
});

test('what an earlier agentd kept of the user\'s choices moves into config.json, under what is chosen there', async (t) => {
  const app = packagedApp(temp(t)), { configPath } = (await preparePackaged(app.options, NO_TOOL))!, first = readJSON(configPath);
  const state = String(first.agentd_state_dir);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'character-runtime.json'), JSON.stringify({ backend: 'codex', reply_language: 'ja', web_access: 'off', history_retention: '7d' }));
  writeFileSync(join(state, 'motion-settings.json'), JSON.stringify({ backend: 'game', parameters: { steps: 6, path_weight: 1.5 }, token_ref: 'motion-1' }));
  writeFileSync(configPath, JSON.stringify({ ...first, history_retention: '30d' }));
  await preparePackaged(app.options, NO_TOOL);
  assert.deepEqual(readJSON(configPath), { ...first, reply_language: 'ja', web_access: 'off', history_retention: '30d',
    motion_realtime: false, motion_steps: 6, motion_path_weight: 1.5 });
  writeFileSync(join(state, 'character-runtime.json'), JSON.stringify({ web_access: 'search_and_fetch' }));
  writeFileSync(configPath, '{');
  await preparePackaged(app.options, NO_TOOL);
  assert.equal(readJSON(configPath).web_access, 'search_and_fetch');
});

test('the rub on her head follows the touch switch, which is on where an earlier version had either on', async (t) => {
  const root = temp(t), app = packagedApp(root);
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, first = readJSON(configPath);
  const saved = async (was: object) => {
    writeFileSync(configPath, JSON.stringify({ ...first, ...was }));
    await preparePackaged(app.options, NO_TOOL);
    const { touch_regions, head_pat } = readJSON(configPath);
    const { regions, pat } = touchSettings(readJSON(configPath), 'mac');
    assert.equal(regions, pat);
    return [touch_regions, head_pat];
  };
  assert.deepEqual(await saved({ touch_regions: false, head_pat: true }), [true, undefined]);
  assert.deepEqual(await saved({ touch_regions: true, head_pat: false }), [true, undefined]);
  assert.deepEqual(await saved({ touch_regions: false, head_pat: false }), [false, undefined]);
  assert.deepEqual(await saved({ head_pat: false }), [true, undefined]);
  assert.deepEqual(await saved({ touch_regions: false }), [false, undefined]);
});

test('the switches of an earlier version for window text, web pages and actions become one, on only where all of them were on at the widest level; with it off, background screenshots would take more, so both are asked', async (t) => {
  const root = temp(t), app = packagedApp(root);
  const { configPath } = (await preparePackaged(app.options, NO_TOOL))!, { share_screen_text: _, ...first } = readJSON(configPath);
  const all = { share_window_text: true, share_page_text: true, share_actions: true, screen_context_level: 'window' };
  const old = Object.keys(all), off = { share_window_text: false, share_page_text: false, share_actions: false };
  const shots = { share_background_screenshots: true };
  for (const [was, now, shot] of [[all, true], [off, false], [{}, false], [{ ...off, share_window_text: true, screen_context_level: 'status' }, false],
    [{ ...all, ...shots }, true, true], [{ ...off, ...shots }, 'ask', 'ask'], [shots, 'ask', 'ask'], [{ ...all, ...shots, share_page_text: false }, 'ask', 'ask'],
    [{ share_screen_text: false, ...shots }, false, true],
    [{ ...all, screen_context_level: 'focused' }, 'ask'], [{ ...all, screen_context_level: undefined }, 'ask'], [{ ...all, share_page_text: false }, 'ask'],
    [{ ...all, share_actions: false }, 'ask'], [{ ...off, share_window_text: true, screen_context_level: 'window' }, 'ask'],
    [{ ...off, share_page_text: true }, 'ask'], [{ ...off, share_actions: true }, 'ask']] as [object, boolean | 'ask', (boolean | 'ask')?][]) {
    writeFileSync(configPath, JSON.stringify({ ...first, ...was }));
    for (const launch of ['first', 'second']) {
      await preparePackaged(app.options, NO_TOOL);
      const saved = readJSON(configPath);
      assert.deepEqual([saved.share_screen_text, saved.share_background_screenshots, old.filter((key) => key in saved)], [now, shot, []], `${launch}: ${JSON.stringify(was)}`);
    }
  }
});

test('a library tool that hangs past its limit is ended, so the launch goes on', { timeout: 10_000 }, async () => {
  assert.equal((await nodePorts.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 300)).status, null);
});
