import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appKitY } from '../src/common/attention.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import type { DropItem } from '../src/common/stack-cards.ts';
import { DropHandover, opsDance } from '../src/main/handover/drop.ts';
import { dragRelease } from '../src/main/handover/window.ts';
import { characterOps } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settle } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

function fakeDesktop() {
  const calls: string[] = [];
  return {
    calls,
    addDrop: (items: DropItem[], truncated: boolean) => calls.push(`drop ${JSON.stringify(items)} truncated=${truncated}`),
    notice: (text: string) => calls.push(`notice ${text}`),
    openQuickInput: (first: unknown) => calls.push(`quickInput ${JSON.stringify(first)}`),
  };
}

test('drop: a package, a model or an archive opens the character page\'s import with the dance files beside it; the rest still becomes a card', async () => {
  const h = importContext();
  try {
    const desktop = fakeDesktop();
    const opened: string[] = [];
    const drops = new DropHandover({ desktop: () => desktop, importMotion: async () => ({ ok: true, action: {} }),
      dance: opsDance(h.ctx, (route) => opened.push(route)) });
    const drop = (...paths: string[]) => drops.drop({ items: paths.map((path) => ({ kind: 'file', path })), x: 0, y: 0, truncated: false });
    for (const name of ['a.acchar', 'a.VRM', 'a.pmx', 'a.zip', 'a.glb', 'a.gltf', 'a.fbx']) drop(`/m/${name}`);
    drop('/m/her.pmx', '/m/dance.vmd', '/m/notes.md');
    await settle(20);
    assert.equal(opened.length, 8);
    for (const route of opened) assert.match(route, /^\/character\?import=[0-9a-f-]{36}$/);
    assert.equal(desktop.calls.length, 1);
    assert.match(desktop.calls[0]!, /notes\.md/);
    const token = new URLSearchParams(opened.at(-1)!.split('?')[1]).get('import');
    const inspect = characterOps(h.ctx)['character.import']!;
    const reply = await inspect([{ step: 'inspect', drop: token }, null], new PageSession(() => {})) as { files: { file: string }[] };
    assert.deepEqual(reply.files.map((x) => x.file), ['her.pmx', 'dance.vmd']);
  } finally {
    h.done();
  }
});

/** An OpsContext with a fake library and link, enough for `character.import`. */
function importContext() {
  const dir = mkdtempSync(join(tmpdir(), 'handover-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  const ctx = {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, avatar: null, switcher: null,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar() {} },
    library: { catalog: join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si', hookCommand: '',
      rosterChanged: () => {},
      runTool: async () => ({ last: '', status: 0, stderr: '' }) },
    confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  } as unknown as OpsContext;
  return { ctx, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a drag let go over a window reads its title only with Option down, window text shared and 屏幕识读 on', async () => {
  const run = async (settings: Record<string, unknown>, alt = true) => {
    const asked: string[] = [], desktop = fakeDesktop();
    const answers: Record<string, FakeAnswer> = { 'input.modifiers': { ok: true, result: { alt } },
      'windows.at_point': { ok: true, result: { window: { window_id: 7, pid: 42, title: 'Secret plan', app_name: 'Pages', app_id: 'com.apple.Pages' } } } };
    await dragRelease({ helper: { request: async (op: string) => { asked.push(op); return answers[op]!; } }, settings: () => settings,
      helperY: appKitY, mainHeight: () => 900, desktop: () => desktop }, { x: 1, y: 1 }, []);
    return { read: asked.includes('windows.at_point'), calls: desktop.calls };
  };
  const on = { share_window_text: true, plugins: { screen_reading: true } };
  const textOff = 'notice 未开启窗口文本读取，可在「功能 › 屏幕感知」中启用';
  for (const settings of [{ plugins: on.plugins }, { ...on, share_window_text: false }, { ...on, screen_context_level: 'status' }]) {
    assert.deepEqual(await run(settings), { read: false, calls: [textOff] }, JSON.stringify(settings));
  }
  for (const plugins of [undefined, {}, { screen_reading: false }]) {
    assert.deepEqual(await run({ ...on, plugins }), { read: false,
      calls: ['notice 「屏幕识读」未开启，没有读取这个窗口：请在「功能」中开启「屏幕识读」'] }, JSON.stringify(plugins));
  }
  assert.deepEqual(await run(on, false), { read: false, calls: [] });
  assert.deepEqual(await run(on), { read: true,
    calls: ['quickInput {"kind":"window","windowId":7,"pid":42,"title":"Secret plan","app":"Pages","bundleId":"com.apple.Pages"}'] });
});

test('window text turned off while the title is being read hands no title over', async () => {
  const desktop = fakeDesktop(), settings = { share_window_text: true, plugins: { screen_reading: true } };
  await dragRelease({ helper: { request: async (op: string): Promise<FakeAnswer> => {
    if (op === 'input.modifiers') return { ok: true, result: { alt: true } };
    settings.share_window_text = false;
    return { ok: true, result: { window: { window_id: 7, pid: 42, title: 'Secret plan', app_name: 'Pages', app_id: 'com.apple.Pages' } } };
  } }, settings: () => settings, helperY: appKitY, mainHeight: () => 900, desktop: () => desktop }, { x: 1, y: 1 }, []);
  assert.deepEqual(desktop.calls, ['notice 未开启窗口文本读取，可在「功能 › 屏幕感知」中启用']);
});
