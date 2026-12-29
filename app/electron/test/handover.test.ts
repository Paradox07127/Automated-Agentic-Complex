import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { PageSession } from '../src/common/page.ts';
import type { DropItem } from '../src/common/stack-cards.ts';
import { DropHandover, opsDance } from '../src/main/handover/drop.ts';
import { dragRelease } from '../src/main/handover/window.ts';
import { characterOps } from '../src/main/ops/character.ts';
import { opsContext } from './ops-context.ts';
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
    const drops = new DropHandover({ desktop: () => desktop, importMotion: async () => ({ ok: true, actions: [{}], failed: [] }),
      dance: opsDance(h.ctx, (route) => opened.push(route)) });
    const drop = (...paths: string[]) => drops.drop({ items: paths.map((path) => ({ kind: 'file', path })), truncated: false });
    for (const name of ['a.acchar', 'a.VRM', 'a.pmx', 'a.zip', 'a.glb', 'a.gltf', 'a.fbx']) drop(`/m/${name}`);
    drop('/m/her.pmx', '/m/dance.vmd', '/m/notes.md');
    await settle(20);
    assert.equal(opened.length, 8);
    drop('/m/dance.vmd', '/m/song.wav', '/m/song.lrc');
    await settle(20);
    assert.match(opened.pop()!, /pane=mmd/, 'a dance with its music and lyrics');
    for (const route of opened) assert.match(route, /^\/character\?import=[0-9a-f-]{36}$/);
    assert.equal(desktop.calls.length, 1);
    assert.match(desktop.calls[0]!, /notes\.md/);
    const token = new URLSearchParams(opened.at(-1)!.split('?')[1]).get('import');
    const inspect = characterOps(h.ctx)['character.import']!;
    const reply = await inspect([{ step: 'inspect', drop: token }, undefined], new PageSession(() => {})) as { files: { file: string }[] };
    assert.deepEqual(reply.files.map((x) => x.file), ['her.pmx', 'dance.vmd']);
  } finally {
    h.done();
  }
});

test('files let go on the talk window become the card a drop on her does, 16 at most', () => {
  const desktop = fakeDesktop();
  const drops = new DropHandover({ desktop: () => desktop, importMotion: async () => ({}), dance: () => false });
  const paths = Array.from({ length: 17 }, (_, i) => `/a/${i}.pdf`);
  assert.equal(drops.files(paths.slice(0, 1), true), true);
  drops.files(paths, true);
  const cards = desktop.calls.map((c) => c.match(/\/a\/\d+\.pdf/g)!);
  assert.deepEqual(cards, [['/a/0.pdf'], paths.slice(0, 16)]);
  assert.deepEqual(desktop.calls.map((c) => c.match(/truncated=\w+/)![0]), ['truncated=false', 'truncated=true']);
  assert.equal([...drops.dropped.values()].length, 17);
});

test('where her engine opens no files, the talk window still takes what is imported and leaves the rest', () => {
  const desktop = fakeDesktop(), imported: string[][] = [];
  const drops = new DropHandover({ desktop: () => desktop, importMotion: async ({ source }) => { imported.push([source]); return { ok: false, reason: 'cancelled' }; },
    dance: (paths) => { imported.push(paths); return true; } });
  for (const name of ['/m/her.vrm', '/m/a.acchar', '/m/dance.vmd', '/m/wave.vrma']) assert.equal(drops.files([name], false), true, name);
  assert.equal(drops.files(['/m/her.pmx', '/m/notes.md'], false), false);
  assert.deepEqual(imported, [['/m/her.vrm'], ['/m/a.acchar'], ['/m/dance.vmd'], ['/m/wave.vrma'], ['/m/her.pmx']]);
  assert.deepEqual(desktop.calls, []);
});

/** An OpsContext with a fake library and link, enough for `character.import`. */
function importContext() {
  const dir = mkdtempSync(join(tmpdir(), 'handover-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  const ctx = opsContext(dir);
  ctx.library = { ...ctx.library, catalog: join(dir, 'library', 'current.json'), runTool: async () => ({ last: '', status: 0, stderr: '' }) };
  return { ctx, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a drag let go over a window reads its title only with Option down, window text shared and 屏幕识读 on', async () => {
  const run = async (settings: Record<string, unknown>, alt = true, onReply = settings) => {
    const asked: string[] = [], desktop = fakeDesktop();
    const answers: Record<string, FakeAnswer> = { 'input.modifiers': { ok: true, result: { alt } },
      'windows.at_point': { ok: true, result: { window: { window_id: 7, pid: 42, title: 'Secret plan', app_name: 'Pages', app_id: 'com.apple.Pages' } } } };
    await dragRelease({ helper: { request: async (op: string) => {
      asked.push(op);
      if (op === 'windows.at_point') settings = onReply;
      return answers[op]!;
    } }, settings: () => settings,
      helperY: appKitY, mainHeight: () => 900, desktop: () => desktop }, { x: 1, y: 1 }, []);
    return { read: asked.includes('windows.at_point'), calls: desktop.calls };
  };
  const on = { share_screen_text: true, plugins: { screen_reading: true } };
  const textOff = 'notice 未开启「读取屏幕文字」，可在「功能 › 屏幕感知」中启用';
  const readingOff = 'notice 「屏幕识读」未开启，没有读取这个窗口：请在「功能」中开启「屏幕识读」';
  for (const settings of [{ plugins: on.plugins }, { ...on, share_screen_text: false }, { ...on, share_screen_text: 'ask' }]) {
    assert.deepEqual(await run(settings), { read: false, calls: [textOff] }, JSON.stringify(settings));
  }
  for (const plugins of [undefined, {}, { screen_reading: false }]) {
    assert.deepEqual(await run({ ...on, plugins }), { read: false, calls: [readingOff] }, JSON.stringify(plugins));
  }
  assert.deepEqual(await run(on, true, { ...on, share_screen_text: false }), { read: true, calls: [textOff] });
  assert.deepEqual(await run(on, true, { ...on, plugins: { screen_reading: false } }), { read: true, calls: [readingOff] });
  assert.deepEqual(await run(on, false), { read: false, calls: [] });
  assert.deepEqual(await run(on), { read: true,
    calls: ['quickInput {"kind":"window","windowId":7,"pid":42,"title":"Secret plan","app":"Pages","bundleId":"com.apple.Pages"}'] });
});
