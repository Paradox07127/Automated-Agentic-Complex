// Exercise local scene selection through the same operations as the settings page.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settingsOps } from '../src/main/ops/settings.ts';
import { activeStudio, studioScenes } from '../src/main/renderer/studio.ts';
import { sceneArguments, rendererEnvironment } from '../src/main/renderer/supervisor.ts';

for (const platform of ['mac', 'windows'] as const) {
  test(platform + ' discovers local scenes, persists one choice per restart and refuses removed scenes', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'local scenes-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'config.json');
    writeFileSync(path, '{"viewport":"fullscreen","unrelated":true}');
    const add = (id: string, title: string) => {
      const dir = join(root, 'scenes', id);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'scene.json');
      writeFileSync(file, JSON.stringify({ id, display: { name: title } }));
      return file;
    };
    let restarts = 0;
    const ctx: OpsContext = {
      surface: 'main', routes, platform, config: { path, supportDir: root, devResources: null },
      agentd: null, store: null, diag: null, library: null, confirm: async () => true,
      supervisor: { restartAvatar: () => { ++restarts; }, restartSoon: () => {} } as OpsContext['supervisor'],
      shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
      clipboard: { writeText: () => {} },
      dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
      app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
    };
    const call = (name: string, ...args: unknown[]) => settingsOps(ctx)['settings.' + name]!(args, new PageSession(() => {}));
    const choices = async () => (await call('schema') as { id: string; options?: unknown[] }[]).find((row) => row.id === 'scn.id')?.options;
    const save = async (id: string) => await call('save', { 'scn.mode': 'box', 'scn.id': id }) as { error?: string; restart: string };
    const raw = () => JSON.parse(readFileSync(path, 'utf8'));
    const active = () => sceneArguments(raw(), raw().viewport, root);
    assert.deepEqual(await choices(), []);
    const b = add('b', '临窗'), a = add('a', '入口');
    writeFileSync(add('invalid', 'Broken'), '{');
    add('Bad', 'Invalid path');
    assert.deepEqual(await choices(), [{ value: 'a', label: '入口' }, { value: 'b', label: '临窗' }]);
    for (const [id, file] of [['b', b], ['a', a]] as const) {
      assert.equal((await save(id)).restart, 'avatar');
      assert.equal((await call('read') as { saved: Record<string, string> }).saved['scn.id'], id);
      assert.deepEqual(active(), ['--agentic-complex-scene-pack', file]);
      assert.deepEqual(sceneArguments(raw(), 'window', root), []);
    }
    assert.equal(restarts, 2);
    rmSync(b);
    for (const bad of ['b', '../a', 'invalid']) assert.ok((await save(bad)).error);
    assert.equal(restarts, 2);
    assert.deepEqual(active(), ['--agentic-complex-scene-pack', a]);
    rmSync(a);
    assert.deepEqual(active(), []);
    await call('save', { 'scn.mode': 'off', 'scn.id': '' });
    assert.equal(restarts, 3);
    assert.equal(raw().unrelated, true);
    assert.equal(raw().scene_mode, 'off');

    const room = join(root, 'scene-projects', 'reading');
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, 'scene.json'), JSON.stringify({ character: 'aster', label: 'Reading' }));
    const data = join(room, 'geometry', 'aster', 'base', 'interaction');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'stage.json'), JSON.stringify({ box: { aspect: 2, height_fraction: 1, floor_v: 0.1 } }));
    const selected = { ...raw(), scene_mode: 'box', scene_id: 'studio:reading' };
    ctx.avatar = { currentCharacter: 'aster' } as OpsContext['avatar'];
    assert.equal(activeStudio(selected), null);
    assert.deepEqual(await choices(), []);
    assert.ok((await save(selected.scene_id)).error);
    assert.equal(restarts, 3);

    const enabled = { ...selected, plugins: { scene_studio: true } };
    writeFileSync(path, JSON.stringify({ ...raw(), plugins: enabled.plugins }));
    assert.equal((await save(selected.scene_id)).restart, 'avatar');
    assert.deepEqual(await choices(), [{ value: selected.scene_id, label: 'Reading' }]);
    assert.equal(activeStudio(enabled), selected.scene_id);
    assert.equal(activeStudio({ ...enabled, viewport: 'window' }), null);
    assert.equal(activeStudio({ ...enabled, scene_mode: 'off' }), null);
    assert.equal(activeStudio({ ...enabled, scene_id: 'atrium' }), null);
    assert.deepEqual(studioScenes(root, 'birch'), []);
    assert.deepEqual(studioScenes(root, 'aster', 'studio:../reading'), []);
    assert.deepEqual(active(), []);
    const studio = studioScenes(root, 'aster', selected.scene_id)[0]!;
    assert.deepEqual(studio.position?.({ x: 0, y: 0, w: 1200, h: 600 }), { x: 600, y: 60, scale: 0.94 });
    const args = sceneArguments(raw(), 'fullscreen', root, 'aster');
    assert.deepEqual(args, ['--agentic-complex-scene-stage', 'reading']);
    assert.deepEqual(rendererEnvironment(args, root, { LANG: 'ja' }, studio), { LANG: 'ja', AAC_STAGE_ROOT: join(room, 'geometry') });
    assert.deepEqual(sceneArguments(raw(), 'window', root, 'aster'), []);
    assert.deepEqual(sceneArguments(selected, 'fullscreen', root, 'aster'), []);
    assert.deepEqual(sceneArguments(raw(), 'fullscreen', root, 'birch'), []);
    assert.deepEqual(rendererEnvironment([], root, { AAC_STAGE_ROOT: room }, studio), {});
    const local = join(root, 'scenes', 'reading');
    mkdirSync(join(local, 'geometry'), { recursive: true });
    writeFileSync(join(local, 'scene.json'), JSON.stringify({ kind: 'stage3d', character: 'aster' }));
    assert.deepEqual(rendererEnvironment(args, root, {}), { AAC_STAGE_ROOT: join(local, 'geometry') });
    assert.deepEqual(rendererEnvironment(args, root, {}, studio), { AAC_STAGE_ROOT: join(room, 'geometry') });
    rmSync(join(data, 'stage.json'));
    assert.equal(studioScenes(root, 'aster').length, 0);
    // A room package serves every character and reaches the renderer as its own directory.
    const hall = join(root, 'scene-projects', 'hall');
    mkdirSync(join(hall, 'room'), { recursive: true });
    writeFileSync(join(hall, 'scene.json'), JSON.stringify({ label: 'Hall' }));
    assert.deepEqual(studioScenes(root, 'birch'), []);
    writeFileSync(join(hall, 'room', 'room.json'), '{}');
    const shared = studioScenes(root, 'birch')[0]!;
    assert.deepEqual([shared.id, shared.label, shared.room, shared.position], ['hall', 'Hall', join(hall, 'room'), null]);
    assert.deepEqual(rendererEnvironment(['--agentic-complex-scene-stage', 'hall'], root, { AAC_ROOM_PACKAGE: 'stale' }, shared), { AAC_ROOM_PACKAGE: join(hall, 'room') });
    assert.deepEqual(rendererEnvironment([], root, { AAC_ROOM_PACKAGE: 'stale' }, shared), {});
    rmSync(hall, { recursive: true });
    assert.ok((await save(selected.scene_id)).error);
    await call('save', { 'plugins.scene_studio': false });
    assert.equal(raw().plugins.scene_studio, false);
    assert.equal(raw().scene_mode, 'off');
    assert.equal(raw().scene_id, '');
    assert.equal(activeStudio(raw()), null);
    assert.equal(restarts, 5);
  });
}

test('a native stage is separate from wallpaper, scoped to the active character and cleared on the next launch', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'three dimensional rooms-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'scenes', 'atrium');
  mkdirSync(join(folder, 'geometry'), { recursive: true });
  writeFileSync(join(folder, 'scene.json'), JSON.stringify({ kind: 'stage3d', character: 'aster', display: { name: 'Atrium' } }));
  const selection = { scene_mode: 'box', scene_id: 'atrium' };
  const args = sceneArguments(selection, 'fullscreen', root, 'aster');
  assert.deepEqual(args, ['--agentic-complex-scene-stage', 'atrium']);
  assert.deepEqual(sceneArguments(selection, 'fullscreen', root, 'birch'), []);
  assert.deepEqual(sceneArguments(selection, 'window', root, 'aster'), []);
  const running = rendererEnvironment(args, root, { LANG: 'ja' });
  assert.deepEqual(running, { LANG: 'ja', AAC_STAGE_ROOT: join(folder, 'geometry') });
  for (const reset of [[], ['--agentic-complex-scene-stage', 'charinfo'], ['--agentic-complex-scene-stage', '../other']]) {
    assert.deepEqual(rendererEnvironment(reset, root, running), { LANG: 'ja' });
  }
});
