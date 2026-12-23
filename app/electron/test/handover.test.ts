// 交给她 (src/common/handover.ts, src/main/handover/*.ts): drops and a window handed to her.
// A fake helper, a fake desktop layer, a fake import and a fake character library.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { appKitY, helperY } from '../src/common/attention.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import type { DropItem } from '../src/common/stack-cards.ts';
import { DropHandover, opsDance } from '../src/main/handover/drop.ts';
import { dragRelease } from '../src/main/handover/window.ts';
import { characterOps, importDroppedMotion } from '../src/main/ops/character.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { settle } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

/** A fake helper answering each op from `answers`; every request is kept. */
function fakeHelper(answers: Record<string, FakeAnswer>) {
  const asked: { op: string; params: Record<string, unknown> | undefined }[] = [];
  return {
    asked,
    request: async (op: string, params?: Record<string, unknown>): Promise<FakeAnswer> => {
      asked.push({ op, params });
      const answer = answers[op];
      if (!answer) throw new Error(`unexpected op ${op}`);
      return answer;
    },
  };
}

/** config.json's `plugins` with 屏幕识读 on. */
const READING = { screen_reading: true };

function fakeDesktop() {
  const calls: string[] = [];
  return {
    calls,
    addDrop: (items: DropItem[], truncated: boolean) => calls.push(`drop ${JSON.stringify(items)} truncated=${truncated}`),
    notice: (text: string) => calls.push(`notice ${text}`),
    openQuickInput: (first: unknown) => calls.push(`quickInput ${JSON.stringify(first)}`),
  };
}

test('drop: dropped VMDs and their audio go to the dance page\'s scan, not to motion import; the rest still becomes a card', async () => {
  const desktop = fakeDesktop();
  const imports: unknown[] = [];
  const dances: string[][] = [];
  const drops = new DropHandover({ desktop: () => desktop, importMotion: async (f) => { imports.push(f); return { ok: true, action: {} }; },
    dance: (paths) => dances.push(paths) > 0, log: () => {} });
  drops.drop({ items: [{ kind: 'file', path: '/m/dance.vmd' }, { kind: 'file', path: '/m/a.vmd' }, { kind: 'file', path: '/m/bgm.m4a' },
    { kind: 'text', text: 'note' }], x: 0, y: 0, truncated: false });
  await settle(20);
  assert.deepEqual(dances, [['/m/dance.vmd', '/m/a.vmd', '/m/bgm.m4a']]);
  assert.deepEqual(imports, []);
  assert.deepEqual(desktop.calls, ['drop [{"kind":"text","text":"note"}] truncated=false']);
});

test('drop while 舞蹈 is off: dropped VMDs open no page and scan nothing; the desktop says where to turn it on', async () => {
  const h = importContext({ linked: true });
  try {
    writeFileSync(h.ctx.config.path, JSON.stringify({ plugins: { dance: false } }));
    const desktop = fakeDesktop();
    const opened: string[] = [];
    const drops = new DropHandover({ desktop: () => desktop, importMotion: async () => ({ ok: true, action: {} }),
      dance: opsDance(h.ctx, (route) => opened.push(route)), log: () => {} });
    drops.drop({ items: [{ kind: 'file', path: '/m/dance.vmd' }, { kind: 'file', path: '/m/bgm.m4a' }], x: 0, y: 0, truncated: false });
    await settle(20);
    assert.deepEqual([opened, h.tools], [[], []]);
    assert.deepEqual(desktop.calls, ['notice 舞蹈已关闭：请在「功能」开启「舞蹈」']);
  } finally {
    h.done();
  }
});

test('drop: a package, a model or an archive opens the character page\'s import with the dance files beside it; the rest still becomes a card', async () => {
  const h = importContext({ linked: true });
  try {
    const desktop = fakeDesktop();
    const opened: string[] = [];
    const drops = new DropHandover({ desktop: () => desktop, importMotion: async () => ({ ok: true, action: {} }),
      dance: opsDance(h.ctx, (route) => opened.push(route)), log: () => {} });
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

/** An OpsContext with a fake library and link, enough for `character.importMotion`. */
function importContext(o: { linked: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'handover-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  const tools: string[][] = [];
  const hello = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: ['actions'] };
  const link = { hello: hello as unknown, currentCharacter: 'si' } as NonNullable<OpsContext['avatar']>;
  const ctx = {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, avatar: o.linked ? link : null, switcher: o.linked ? { busy: false, held: false } : null,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => {
        (link as { hello: unknown }).hello = null;
        setTimeout(() => { (link as { hello: unknown }).hello = hello; }, 20);
      } },
    library: { catalog: join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si', hookCommand: '',
      rosterChanged: () => {},
      runTool: async (script: string, args: string[]) => {
        tools.push([script, ...args]);
        return { last: JSON.stringify({ ok: true, action: { id: 'mmd_dance', title: 'dance', duration_s: 3, has_bgm: false } }), status: 0,
          stderr: '' };
      } },
    confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  } as unknown as OpsContext;
  return { ctx, tools, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('importDroppedMotion runs character.importMotion on the dropped files without a panel; without her link it says so', async () => {
  const linked = importContext({ linked: true });
  try {
    const reply = await importDroppedMotion(linked.ctx, { source: '/m/walk.bvh', bgm: '/m/song.mp3' });
    assert.equal(reply.ok, true);
    assert.equal((reply.action as { title: string }).title, 'dance');
    assert.deepEqual(linked.tools[0]!.slice(0, 9), ['motion_tool.py', 'import', '--library', join(linked.ctx.config.supportDir!, 'library'),
      '--character', 'si', '--source', '/m/walk.bvh', '--bgm']);
    assert.equal(linked.tools[0]![9], '/m/song.mp3');
  } finally {
    linked.done();
  }
  const alone = importContext({ linked: false });
  try {
    assert.deepEqual(await importDroppedMotion(alone.ctx, { source: '/m/walk.bvh', bgm: null }),
      { ok: false, reason: 'internal', detail: '角色画面未连接（配置异常）' });
    assert.deepEqual(alone.tools, []);
  } finally {
    alone.done();
  }
});

test('dragRelease: with Option down, the layer-0 window under the release point, outside her pids, opens 快速输入', async () => {
  const helper = fakeHelper({
    'input.modifiers': { ok: true, result: { alt: true, shift: false, control: false, meta: false } },
    'windows.at_point': { ok: true, result: { window: { window_id: 7, pid: 42, bounds: {}, layer: 0, alpha: 1, title: 'Doc', app_name: 'Pages', app_id: 'com.apple.Pages' } } },
  });
  const desktop = fakeDesktop();
  const ports = { helper, settings: () => ({ share_window_text: true, plugins: READING }), helperY: appKitY, mainHeight: () => 1000, desktop: () => desktop };
  await dragRelease(ports, { x: 300, y: 200 }, [11, 12]);
  assert.deepEqual(helper.asked, [{ op: 'input.modifiers', params: undefined },
    { op: 'windows.at_point', params: { point: { x: 300, y: 800 }, exclude_pids: [11, 12], layer0_only: true, include_titles: true } }]);
  assert.deepEqual(desktop.calls, ['quickInput {"kind":"window","windowId":7,"pid":42,"title":"Doc","app":"Pages","bundleId":"com.apple.Pages"}']);
  helper.asked.length = 0;
  await dragRelease({ ...ports, helperY }, { x: 5, y: 6 }, []);
  assert.deepEqual(helper.asked[1]!.params!.point, { x: 5, y: 6 });
});

test('dragRelease: with text sharing off or level status no window is asked for, so no title is read; with it on the title is attached', async () => {
  const run = async (settings: Record<string, unknown>) => {
    const helper = fakeHelper({ 'input.modifiers': { ok: true, result: { alt: true, shift: false, control: false, meta: false } },
      'windows.at_point': { ok: true, result: { window: { window_id: 7, pid: 42, bounds: {}, layer: 0, alpha: 1, title: 'Secret plan',
        app_name: 'Pages', app_id: 'com.apple.Pages' } } } });
    const desktop = fakeDesktop();
    await dragRelease({ helper, settings: () => settings, helperY: appKitY, mainHeight: () => 900, desktop: () => desktop }, { x: 1, y: 1 }, []);
    return { asked: helper.asked, calls: desktop.calls };
  };
  for (const settings of [{}, { share_window_text: false }, { share_window_text: true, screen_context_level: 'status' }]) {
    const off = await run(settings);
    assert.deepEqual(off.asked.map((a) => a.op), ['input.modifiers'], JSON.stringify(settings));
    assert.ok(!off.asked.some((a) => a.params?.include_titles === true), JSON.stringify(settings));
    assert.deepEqual(off.calls, ['notice 未开启窗口文本读取，可在「功能 › 屏幕感知」中启用']);
  }
  const on = await run({ share_window_text: true, plugins: READING });
  assert.equal(on.asked[1]!.params!.include_titles, true);
  assert.deepEqual(on.calls, ['quickInput {"kind":"window","windowId":7,"pid":42,"title":"Secret plan","app":"Pages","bundleId":"com.apple.Pages"}']);
});

test('dragRelease: no Option asks for no window; text sharing off or level status, or no window, says why', async () => {
  const up = (alt: boolean, window: unknown, settings: Record<string, unknown>) => {
    const helper = fakeHelper({ 'input.modifiers': { ok: true, result: { alt, shift: false, control: false, meta: false } },
      'windows.at_point': { ok: true, result: { window } } });
    const desktop = fakeDesktop();
    return { helper, desktop, ports: { helper, settings: () => settings, helperY: appKitY, mainHeight: () => 900, desktop: () => desktop } };
  };
  const off = up(false, null, { share_window_text: true });
  await dragRelease(off.ports, { x: 1, y: 1 }, []);
  assert.deepEqual(off.helper.asked.map((a) => a.op), ['input.modifiers']);
  assert.deepEqual(off.desktop.calls, []);
  const window = { window_id: 1, pid: 2, bounds: {}, layer: 0, alpha: 1 };
  for (const settings of [{}, { share_window_text: true, screen_context_level: 'status' }]) {
    const s = up(true, window, settings);
    await dragRelease(s.ports, { x: 1, y: 1 }, []);
    assert.deepEqual(s.desktop.calls, ['notice 未开启窗口文本读取，可在「功能 › 屏幕感知」中启用']);
  }
  const none = up(true, null, { share_window_text: true, plugins: READING });
  await dragRelease(none.ports, { x: 1, y: 1 }, []);
  assert.deepEqual(none.desktop.calls, ['notice 当前位置没有可读取的窗口']);
  const untitled = up(true, window, { share_window_text: true, plugins: READING });
  await dragRelease(untitled.ports, { x: 1, y: 1 }, []);
  assert.deepEqual(untitled.desktop.calls, ['quickInput {"kind":"window","windowId":1,"pid":2,"title":null,"app":null,"bundleId":null}']);
  const failed = fakeHelper({ 'input.modifiers': { ok: false, error: { code: 'helper_exited', message: 'gone' } } });
  const quiet = fakeDesktop();
  await dragRelease({ helper: failed, settings: () => ({ share_window_text: true }), helperY: appKitY, mainHeight: () => 900,
    desktop: () => quiet }, { x: 1, y: 1 }, []);
  assert.deepEqual(failed.asked.map((a) => a.op), ['input.modifiers']);
  assert.deepEqual(quiet.calls, []);
});

test('dragRelease: with 屏幕识读 off or unset no window is asked for, so no title is read, and the notice says it is off', async () => {
  for (const plugins of [undefined, {}, { screen_reading: false, computer_use: true }]) {
    const helper = fakeHelper({ 'input.modifiers': { ok: true, result: { alt: true, shift: false, control: false, meta: false } },
      'windows.at_point': { ok: true, result: { window: { window_id: 7, pid: 42, bounds: {}, layer: 0, alpha: 1, title: 'Secret plan' } } } });
    const desktop = fakeDesktop();
    await dragRelease({ helper, settings: () => ({ share_window_text: true, plugins }), helperY: appKitY, mainHeight: () => 900,
      desktop: () => desktop }, { x: 1, y: 1 }, []);
    assert.deepEqual(helper.asked.map((a) => a.op), ['input.modifiers'], JSON.stringify(plugins));
    assert.deepEqual(desktop.calls, ['notice 「屏幕识读」未开启，没有读取这个窗口：请在「功能」中开启「屏幕识读」'], JSON.stringify(plugins));
  }
});
