// character.*, mmd.* and onboarding.* ops, over fakes of agentd and the tools.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle, type Surface } from '../src/common/bridge.ts';
import { toolFailure } from '../src/common/character.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AgentdClient } from '../src/main/agentd/client.ts';
import { flushLogs } from '../src/main/log.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import type { ToolResult } from '../src/main/ops/context.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { characterOps, type ImportPicker } from '../src/main/ops/character.ts';
import { writeLibrary } from './character-package.ts';

interface Fake {
  /** agentd's `GET /state` character; undefined: agentd does not answer. */
  character?: string | null;
  facts: { fact_id: string; kind: string; text: string; version: number }[];
  /** Status of agentd's memory writes. */
  writeStatus: number;
  sent: string[];
  tools: string[][];
  tool: (args: string[]) => ToolResult;
  /** What the package check's open panel picks; null: cancelled. */
  picked: string | null;
  restarts: number;
  rosters: number;
  /** The host link; absent without a renderer. */
  avatar?: { -readonly [K in 'currentCharacter' | 'currentAppearance' | 'appearances' | 'layers' | 'hiddenLayers']: AvatarHost[K] };
  /** The character switch; absent without a renderer link. */
  switcher?: NonNullable<OpsContext['switcher']> & { current: string | null };
  /** `switcher.held` at each `GET /state`. */
  heldAtState: (boolean | undefined)[];
  /** Calls of `supervisor.restartAvatar`. */
  avatarRestarts: number;
  /** The look pictures; absent without them. */
  thumbs?: NonNullable<OpsContext['lookThumbs']>;
}

function setUp(dir: string, fake: Fake, surface: Surface = 'main') {
  const request = async (method: string, path: string, json?: unknown) => {
    if (path === '/state') fake.heldAtState.push(fake.switcher?.held);
    if (fake.character === undefined) throw new Error('offline');
    fake.sent.push(`${method} ${path}${json === undefined ? '' : ` ${JSON.stringify(json)}`}`);
    const reply = (status: number, body: unknown) => ({ status, body: Buffer.from(JSON.stringify(body)) });
    if (path === '/state') return reply(200, { character: fake.character });
    if (path === '/memory') return reply(200, { facts: fake.facts });
    if (path === '/diag/state') return reply(200, { hooks: { claude: { installed: false } } });
    return reply(fake.writeStatus, {});
  };
  const agentd = {
    request,
    json: async (method: string, path: string, json?: unknown) => {
      const reply = await request(method, path, json);
      return { status: reply.status, body: JSON.parse(reply.body.toString('utf8')) as Record<string, unknown> };
    },
  } as unknown as AgentdClient;
  const ctx: OpsContext = {
    surface, routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd, store: null, diag: null,
    avatar: fake.avatar as AvatarHost | undefined, switcher: fake.switcher, lookThumbs: fake.thumbs,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => { fake.restarts += 1; }, avatar: () => ({ kind: 'stopped' }),
      restartAvatar: () => { fake.avatarRestarts += 1; } },
    library: {
      catalog: join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si', hookCommand: "'py' hooks.py",
      runTool: async (script, args) => { fake.tools.push([script, ...args]); return fake.tool(args); },
      rosterChanged: () => { fake.rosters += 1; },
    },
    confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {},
  };
  const picker: ImportPicker = { files: async () => [], folder: async () => null,
    filesOrFolder: async () => (fake.picked === null ? [] : [fake.picked]), saveAs: async () => null };
  const ops = new Map([...registry(ctx), ...Object.entries(characterOps(ctx, picker))]), page = new PageSession(() => {});
  return (op: string, ...args: unknown[]) => handle(surface, { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
}

const SI = { id: 'si', version: '1.2.2', display: { name: { 'zh-Hans': '斯', en: 'Si' } }, components: { voice: { character: 'si', language: 'zh' } } };
const CEDAR = { id: 'cedar', display: { name: { 'zh-Hans': '陈' } } };
/** The size of `id`'s character.json in the fixture's library, its package's only entry. */
const bytes = (id: string) => Buffer.byteLength(JSON.stringify(id === 'si' ? SI : CEDAR));
/** The install time character.list gives `id`'s package file in the fixture's library. */
const installedAt = (dir: string, id: string) =>
  Math.floor(statSync(join(dir, 'library', 'packages', id, id === 'si' ? '1.2.2.acchar' : '1.0.0.acchar')).mtimeMs);
const NO_IMPORTS = { outfits: 0, motions: 0 };

/** character_tool's check of `source`: a new si. */
const checked = (source: string): ToolResult => ({ status: 0, stderr: '', last: JSON.stringify([{ source, id: 'si', name: '斯',
  incoming_version: '1.2.2', installed_version: null, relation: 'new', installed_imports: { outfits: 0, motions: 0 } }]) });

/** `character.importPackage`'s check of the picked package, then the install of what it found. */
async function importPicked(call: ReturnType<typeof setUp>): Promise<unknown> {
  const check = await call('character.importPackage', { step: 'check', folder: false }) as { value: { ok: boolean; token?: string } };
  if (!check.value.ok) return check.value;
  const install = await call('character.importPackage', { step: 'install', token: check.value.token, items: [{ index: 0, replace: false }] });
  return (install as { value: unknown }).value;
}

const INSTALLED = { ok: true, results: [{ index: 0, source: '/pkg/si.acchar', name: '斯', id: 'si', outcome: 'installed' }] };

function withDir(body: (dir: string, fake: Fake) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'character-'));
    writeLibrary(join(dir, 'library'), [{ id: 'si', entries: { 'character.json': SI } }, { id: 'cedar', entries: { 'character.json': CEDAR } }]);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ python: '/usr/bin/python3', motion_playlist: { items: ['a'], loop: 'one', speed: 2 } }));
    const fake: Fake = { character: 'si', facts: [], writeStatus: 200, sent: [], tools: [], picked: null, restarts: 0, rosters: 0,
      heldAtState: [], avatarRestarts: 0, tool: () => ({ last: '{}', status: 0, stderr: '' }) };
    try {
      await body(dir, fake);
    } finally {
      await flushLogs();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('while agentd does not answer the motion ops, the playlist and the list take the switch\'s character, held before it is read', withDir(async (dir, fake) => {
  // Launched as si (`library.launched`), switched to cedar.
  fake.switcher = { busy: false, held: false, current: 'cedar', hold: () => assert.fail('unused'), switchOutcome: async () => assert.fail('unused') };
  fake.character = undefined;
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.removeMotion', 'cedar', 'm'), { ok: true, value: { ok: true, id: 'm' } });
  const args = fake.tools.at(-1)!;
  assert.equal(args[args.indexOf('--character') + 1], 'cedar');
  assert.deepEqual(fake.heldAtState, [true], 'the switch is held when the character is read');
  assert.equal(fake.switcher.held, false);
  assert.deepEqual(await call('character.getPlaylist', 'cedar'), { ok: true, value: { items: ['a'], loop: 'one', speed: 2 } });
  assert.deepEqual(((await call('character.list')) as { value: { id: string; active: boolean }[] }).value.map((c) => [c.id, c.active]),
    [['si', false], ['cedar', true]]);
  fake.switcher.current = null;
  assert.deepEqual(await call('character.listImportedMotions', 'cedar'), { ok: true, value: { ok: false, reason: 'internal', detail: '角色渲染进程尚未连接' } });
}));

test('character.list gives the current character the appearances and the worn appearance\'s layers the renderer reported', withDir(async (dir, fake) => {
  fake.avatar = { currentCharacter: 'si', currentAppearance: 'summer',
    appearances: [{ id: 'default', name: '默认', kind: 'outfit', desc: '常服' }, { id: 'summer', name: '夏装' }],
    layers: [{ id: 'coat', name: '外套', appearances: ['summer'] }, { id: 'hat', name: '帽子', appearances: ['default'] }, { id: 'bag', name: '包' }],
    hiddenLayers: ['bag'] };
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.list'), { ok: true, value: [
    { id: 'si', name: '斯', en: 'Si', version: '1.2.2', active: true, voice: true, stage: false, bytes: bytes('si'),
      installedAt: installedAt(dir, 'si'), imports: NO_IMPORTS,
      appearances: [{ id: 'default', name: '默认', desc: '常服', kind: 'outfit' }, { id: 'summer', name: '夏装', desc: '' }],
      layers: [{ id: 'coat', name: '外套', visible: true }, { id: 'bag', name: '包', visible: false }] },
    { id: 'cedar', name: '陈', en: '', version: '', active: false, appearances: [], voice: false, stage: false, bytes: bytes('cedar'),
      installedAt: installedAt(dir, 'cedar'), imports: NO_IMPORTS },
  ] });
  // While the renderer still shows another character its lists are not this one's.
  fake.avatar.currentCharacter = 'cedar';
  assert.deepEqual(((await call('character.list')) as { value: Record<string, unknown>[] }).value[0],
    { id: 'si', name: '斯', en: 'Si', version: '1.2.2', active: true, appearances: [], voice: true, stage: false, bytes: bytes('si'),
      installedAt: installedAt(dir, 'si'), imports: NO_IMPORTS });
}));

test('character.list lists every character when an imported appearance has no import report or a package the scan passed cannot be read', withDir(async (dir, fake) => {
  fake.avatar = { currentCharacter: 'si', currentAppearance: 'default',
    appearances: [{ id: 'default', name: '默认' }, { id: 'mod_1', name: '模组', kind: 'imported' }], layers: [], hiddenLayers: [] };
  fake.tool = () => ({ last: '[]', status: 0, stderr: '' });
  writeFileSync(join(dir, 'library', 'packages', 'cedar', '1.0.0.acchar'), 'not a package');
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.list'), { ok: true, value: [
    { id: 'si', name: '斯', en: 'Si', version: '1.2.2', active: true, voice: true, stage: false, bytes: bytes('si'),
      installedAt: installedAt(dir, 'si'), imports: NO_IMPORTS,
      appearances: [{ id: 'default', name: '默认', desc: '' }, { id: 'mod_1', name: '模组', desc: '', kind: 'imported', warnings: [] }] },
    { id: 'cedar', name: 'cedar', en: '', active: false, appearances: [], voice: false, installedAt: installedAt(dir, 'cedar'), damaged: true },
  ] });
}));

test('character.list gives each package its install time and her live imports, a damaged one no imports', withDir(async (dir, fake) => {
  fake.tool = () => ({ last: '[]', status: 0, stderr: '' });
  const library = join(dir, 'library');
  writeLibrary(library, [{ id: 'si', entries: { 'character.json': SI, 'provenance/vmd-solo.json': { action: 'mmd_solo' } },
    overlay: { 'provenance/vmd-duet.json': { action: 'mmd_duet' } } }, { id: 'cedar', entries: { 'character.json': CEDAR } }]);
  const at = new Date('2026-10-02T08:00:00Z');
  utimesSync(join(library, 'packages', 'si', '1.2.2.acchar'), at, at);
  writeFileSync(join(library, 'packages', 'cedar', '1.0.0.acchar'), 'not a package');
  const call = setUp(dir, fake);
  const listed = async () => (await call('character.list') as { value: Record<string, unknown>[] }).value;
  let [si, cedar] = await listed();
  assert.equal(si!.installedAt, at.getTime());
  assert.deepEqual(si!.imports, { outfits: 0, motions: 0 });
  assert.equal(typeof cedar!.installedAt, 'number');
  assert.equal('imports' in cedar!, false);

  const records = join(library, 'user', 'si', 'imports');
  mkdirSync(join(records, 'outfit'), { recursive: true });
  mkdirSync(join(records, 'motion'), { recursive: true });
  mkdirSync(join(library, 'mmd-library'), { recursive: true });
  const outfits = [{ appearance: 'mod_a', removed_at: null }, { appearance: 'mod_b', removed_at: '2026-10-03T00:00:00+00:00' }];
  writeFileSync(join(records, 'outfit', 'imports.json'), JSON.stringify({ imports: outfits }));
  writeFileSync(join(records, 'motion', 'imports.json'), JSON.stringify({ imports: [{ action: 'take_a', removed_at: null }] }));
  // A shared dance counts once she has it baked, in the package or its overlay.
  writeFileSync(join(library, 'mmd-library', 'index.json'), JSON.stringify({ entries: [{ id: 'mmd_solo', removed_at: null },
    { id: 'mmd_duet', removed_at: null }, { id: 'mmd_other', removed_at: null }, { id: 'mmd_gone', removed_at: '2026-10-03T00:00:00+00:00' }] }));
  [si] = await listed();
  assert.deepEqual(si!.imports, { outfits: 1, motions: 3 });
  outfits.push({ appearance: 'mod_c', removed_at: null });
  writeFileSync(join(records, 'outfit', 'imports.json'), JSON.stringify({ imports: outfits }));
  [si] = await listed();
  assert.deepEqual(si!.imports, { outfits: 2, motions: 3 });
  // Records that cannot be read give no count.
  writeFileSync(join(records, 'outfit', 'imports.json'), '{');
  [si] = await listed();
  assert.equal('imports' in si!, false);
}));

test('character.list scans for damage once per catalog revision, and again after the roster changed', withDir(async (dir, fake) => {
  fake.tool = () => ({ last: '[]', status: 0, stderr: '' });
  const call = setUp(dir, fake);
  const scans = () => fake.tools.filter((t) => t[1] === 'damage').length;
  await call('character.list');
  await call('character.list');
  assert.equal(scans(), 1);
  const catalog = join(dir, 'library', 'current.json');
  writeFileSync(catalog, JSON.stringify({ ...JSON.parse(readFileSync(catalog, 'utf8')), revision: 2 }));
  await call('character.list');
  assert.equal(scans(), 2);
  fake.picked = '/pkg/si.acchar';
  fake.tool = (args) => (args[0] === 'check' ? checked(args[1]!) : { last: args[0] === 'damage' ? '[]' : '{}', status: 0, stderr: '' });
  assert.deepEqual(await importPicked(call), INSTALLED);
  await call('character.list');
  assert.equal(scans(), 3);
}));

test('a package imported into a library agentd runs without a character restarts agentd and the renderer', withDir(async (dir, fake) => {
  const call = setUp(dir, fake);
  fake.tool = (args) => (args[0] === 'check' ? checked(args[1]!) : { last: '{}', status: 0, stderr: '' });
  assert.deepEqual(await importPicked(call), { ok: false, reason: 'cancelled' });
  fake.picked = '/pkg/si.acchar';
  fake.character = null;
  assert.deepEqual(await importPicked(call), INSTALLED);
  assert.deepEqual(fake.tools.at(-1), ['character_tool.py', 'install', '/pkg/si.acchar', '--library', join(dir, 'library')]);
  assert.equal(fake.restarts, 1);
  assert.equal(fake.avatarRestarts, 1, 'the renderer starts again too, on the new roster (restartChildren)');
  fake.character = 'si';
  assert.deepEqual(await importPicked(call), INSTALLED);
  assert.equal(fake.restarts, 1, 'agentd has a character');
  assert.equal(fake.avatarRestarts, 1);
  assert.equal(fake.rosters, 2, 'each import that succeeded refreshes the roster the renderer launches from');
  fake.tool = (args) => (args[0] === 'check' ? checked(args[1]!) : { last: '', status: 2, stderr: 'bad package' });
  assert.deepEqual(await importPicked(call), { ok: true, results: [{ ...INSTALLED.results[0], outcome: 'failed', reason: 'internal_error', detail: 'bad package' }] });
  assert.equal(fake.rosters, 2);
}));

test('motion ops check ids and titles, run motion_tool on the current character and pass on its failures', withDir(async (dir, fake) => {
  const call = setUp(dir, fake);
  const bad = { ok: false, error: { code: 'bad_args', detail: 'character.renameMotion' } };
  assert.deepEqual(await call('character.renameMotion', 'si', 'm', '   '), bad);
  assert.deepEqual(await call('character.renameMotion', 'si', 'x'.repeat(65), 'ok'), bad);
  assert.deepEqual(await call('character.renameMotion', 'si', 'm', '字'.repeat(65)), bad);
  assert.deepEqual(await call('character.removeMotion', 'si', ''), { ok: false, error: { code: 'bad_args', detail: 'character.removeMotion' } });
  fake.tool = (args) => ({ last: JSON.stringify({ id: 'm', title: args.find((a) => a.startsWith('--title='))?.slice(8) }), status: 0, stderr: '' });
  assert.deepEqual(await call('character.renameMotion', 'si', 'm', '  慢舞 '), { ok: true, value: { ok: true, id: 'm', title: '慢舞' } });
  assert.deepEqual(fake.tools.at(-1), ['motion_tool.py', 'rename', '--library', join(dir, 'library'), '--character', 'si', '--action=m',
    '--title=慢舞']);
  // A title starting with "-" stays the value of --title for argparse.
  assert.deepEqual(await call('character.renameMotion', 'si', 'm', '-intro'), { ok: true, value: { ok: true, id: 'm', title: '-intro' } });
  assert.ok(fake.tools.at(-1)!.includes('--title=-intro'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ action_switches: { si: { m: true, n: false } } }));
  assert.deepEqual(await call('character.removeMotion', 'si', 'm'), { ok: true, value: { ok: true, id: 'm' } });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { action_switches: { si: { n: false } } });
  fake.tool = () => ({ last: '', status: 1, stderr: '{"reason": "unknown_action", "detail": "m"}\n' });
  assert.deepEqual(await call('character.removeMotion', 'si', 'm'), { ok: true, value: { ok: false, reason: 'unknown_action', detail: 'm' } });
  fake.character = null;
  assert.deepEqual(await call('character.listImportedMotions', 'si'), { ok: true, value: { ok: false, reason: 'internal', detail: '角色渲染进程尚未连接' } });
  assert.deepEqual(toolFailure('Traceback\n{"reason": "nope"}\n'), { reason: 'internal', detail: 'Traceback\n{"reason": "nope"}' });
}));

test('her expressions and her 3D stage come from the presentation rows, which name entries from the package root', withDir(async (dir, fake) => {
  const ref = (file: string) => ({ file });
  writeLibrary(join(dir, 'library'), [{ id: 'si', entries: {
    'character.json': { ...SI, components: { ...SI.components, render: { native_bundle: ref('bundle.json') } } },
    'bundle.json': { schema: 'metal-native-character-bundle/v1', characters: [{ id: 'si', presentation: ref('presentation.json') }] },
    'presentation.json': { animation: { data: [ref('animation/expression-availability.json')] }, interaction: { data: [ref('interaction/stage.json')] } },
    'animation/expression-availability.json': { poses: [{ name: 'data_facialmorph_emotion_happym', adaptable: true },
      { name: 'data_facialmorph_emotion_sadl', adaptable: false }, { name: 'data_facialmorph_mouth_a', adaptable: true }] },
    'interaction/stage.json': {},
  } }]);
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.expressions'), { ok: true, value: [{ id: 'data_facialmorph_emotion_happym', name: 'happym' }] });
  assert.equal(((await call('character.list')) as { value: { stage: boolean }[] }).value[0]!.stage, true);
}));

test('the playlist is config.json motion_playlist, one for every character', withDir(async (dir, fake) => {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ python: '/usr/bin/python3' }));
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.getPlaylist', 'si'), { ok: true, value: { items: [], loop: 'off', speed: 1 } });
  const invalid = { ok: false, error: { code: 'invalid_args', detail: '{items, loop: off|one|all, speed: 0.5|1|2}' } };
  assert.deepEqual(await call('character.setPlaylist', 'si', { items: [], loop: 'all', speed: 3 }), invalid);
  assert.deepEqual(await call('character.setPlaylist', 'si', { items: Array(193).fill('a'), loop: 'all', speed: 1 }), invalid);
  assert.deepEqual(await call('character.setPlaylist', 'si', { items: [''], loop: 'all', speed: 1 }),
    { ok: false, error: { code: 'invalid_args', detail: 'items: action ids of 1-64 bytes' } });
  assert.deepEqual(await call('character.setPlaylist', 'si', { items: ['b', 'c'], loop: 'all', speed: 0.5 }), { ok: true, value: { ok: true } });
  assert.deepEqual(await call('character.getPlaylist', 'si'), { ok: true, value: { items: ['b', 'c'], loop: 'all', speed: 0.5 } });
  const file = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(file.motion_playlist, { items: ['b', 'c'], loop: 'all', speed: 0.5 });
  assert.equal(file.python, '/usr/bin/python3');
  fake.character = 'cedar';
  assert.deepEqual(await call('character.getPlaylist', 'cedar'), { ok: true, value: { items: ['b', 'c'], loop: 'all', speed: 0.5 } });
  fake.character = null;
  assert.deepEqual(await call('character.getPlaylist', 'si'), { ok: false, error: { code: 'failed', detail: '角色渲染进程尚未连接' } });
}));

test('a motion edit, the motion list or a playlist call meant for a character no longer current is refused and runs nothing', withDir(async (dir, fake) => {
  const call = setUp(dir, fake);
  const changed = { ok: true, value: { ok: false, reason: 'character_changed', detail: '当前角色已切换，本次修改未生效' } };
  assert.deepEqual(await call('character.removeMotion', 'cedar', 'm'), changed);
  assert.deepEqual(await call('character.renameMotion', 'cedar', 'm', '慢舞'), changed);
  assert.deepEqual(await call('character.listImportedMotions', 'cedar'), changed);
  assert.deepEqual(fake.tools, [], 'motion_tool did not run');
  assert.deepEqual(await call('character.removeMotion', '', 'm'), { ok: false, error: { code: 'bad_args', detail: 'character.removeMotion' } });
  const before = readFileSync(join(dir, 'config.json'), 'utf8');
  const refused = { ok: false, error: { code: 'character_changed', detail: '当前角色已切换，本次修改未生效' } };
  assert.deepEqual(await call('character.setPlaylist', 'cedar', { items: ['b'], loop: 'off', speed: 1 }), refused);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), before, 'neither list was written');
  assert.deepEqual(await call('character.getPlaylist', 'cedar'), refused);
  assert.deepEqual(await call('character.setPlaylist', { items: ['b'], loop: 'off', speed: 1 }),
    { ok: false, error: { code: 'invalid_args', detail: 'character id' } });
  assert.deepEqual(await call('character.getPlaylist'), { ok: false, error: { code: 'invalid_args', detail: 'character id' } });
}));

test('the imported motion list holds no switch, and answers while an import holds it', withDir(async (dir, fake) => {
  fake.switcher = { busy: false, held: false, current: 'si', hold: () => assert.fail('unused'), switchOutcome: async () => assert.fail('unused') };
  fake.tool = () => ({ last: JSON.stringify({ motions: [] }), status: 0, stderr: '' });
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.listImportedMotions', 'si'), { ok: true, value: { ok: true, motions: [] } });
  assert.deepEqual(fake.heldAtState, [false], 'a switch can start while the list is read');
  fake.switcher.held = true;
  assert.deepEqual(await call('character.listImportedMotions', 'si'), { ok: true, value: { ok: true, motions: [] } });
  assert.equal(fake.switcher.held, true, 'the import keeps its hold');
}));

test('import and MMD sync states are idle and their watches subscribe, as the look pictures\' does', withDir(async (dir, fake) => {
  const call = setUp(dir, fake);
  assert.deepEqual(await call('character.importState'),
    { ok: true, value: { running: false, kind: null, title: null, stage: null, fraction: 0 } });
  assert.deepEqual(await call('mmd.syncState'),
    { ok: true, value: { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 } });
  assert.deepEqual(await call('character.onImport', 1), { ok: true, value: null });
  assert.deepEqual(await call('mmd.onSync', 2), { ok: true, value: null });
  assert.deepEqual(await call('character.onLooks', 3), { ok: true, value: null });
  fake.tool = () => ({ last: '', status: 1, stderr: 'boom' });
  assert.deepEqual(await call('mmd.list'), { ok: true, value: { ok: false, reason: 'internal', detail: 'boom' } });
}));

test('onboarding walks its four steps without agentd; 完成 stores only onboarding_done, so a choice saved on the way stays', withDir(async (dir, fake) => {
  const call = setUp(dir, fake, 'onboarding');
  const state = async (op: string, ...args: unknown[]) => {
    const r = await call(op, ...args);
    if (!r.ok) return r.error;
    return r.value as Record<string, unknown>;
  };
  assert.deepEqual(await state('onboarding.state'), {
    steps: [{ id: 1, number: '01', title: '角色', result: 'todo' }, { id: 2, number: '02', title: '对话', result: 'todo' },
      { id: 3, number: '03', title: '声音', result: 'todo' }, { id: 4, number: '04', title: '完成', result: 'todo' }],
    step: 1, done: false, canAdvance: true, characterName: 'Si', completionError: null,
  });
  assert.deepEqual(await state('onboarding.back'), { code: 'invalid_state', detail: 'cannot go back' });
  assert.deepEqual(await state('onboarding.complete'), { code: 'invalid_state', detail: 'complete at the last step' });
  for (const step of [2, 3, 4]) assert.equal((await state('onboarding.advance') as Record<string, unknown>).step, step);
  assert.deepEqual(await state('onboarding.advance'), { code: 'invalid_state', detail: 'cannot advance this step' });
  for (const bad of ['pet', { companion: 'pet' }, { destination: 'privacy' }, { destination: 'home', extra: 1 }, ['home']]) {
    assert.deepEqual(await state('onboarding.complete', bad), { code: 'invalid_args', detail: 'onboarding destination' }, JSON.stringify(bad));
  }
  const end = await state('onboarding.complete') as Record<string, unknown>;
  assert.equal(end.done, true);
  assert.equal(end.completionError, null);
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal(config.onboarding_done, true);
  assert.equal(config.plugins, undefined, 'the end writes no choice');
  assert.equal(fake.restarts, 0, 'nothing changed that agentd takes at start');
  assert.deepEqual(fake.sent, [], 'the guide asks agentd for nothing');
  assert.deepEqual(await state('onboarding.complete'), { code: 'invalid_state', detail: 'complete at the last step' });
}));

test('character.list gives an imported look the time of its live import record, and none without one', withDir(async (dir, fake) => {
  fake.avatar = { currentCharacter: 'si', currentAppearance: 'default',
    appearances: [{ id: 'default', name: '默认' }, { id: 'mod_1', name: '模组', kind: 'imported' }, { id: 'mod_2', name: '模组二', kind: 'imported' }], layers: [], hiddenLayers: [] };
  const records = join(dir, 'library', 'user', 'si', 'imports', 'outfit');
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, 'imports.json'), JSON.stringify({ imports: [
    { appearance: 'mod_1', name: '模组', created_at: '2026-10-12T13:04:00+00:00', removed_at: null },
    { appearance: 'mod_2', name: '模组二', created_at: '2026-10-01T00:00:00+00:00', removed_at: '2026-10-02T00:00:00+00:00' }] }));
  const call = setUp(dir, fake);
  const [si] = ((await call('character.list')) as { value: { appearances: Record<string, unknown>[] }[] }).value;
  const [own, mod1, mod2] = si!.appearances;
  assert.equal('importedAt' in own!, false);
  assert.equal(mod1!.importedAt, Date.parse('2026-10-12T13:04:00+00:00'));
  assert.equal('importedAt' in mod2!, false, 'a removed import has no time');
}));

test('character.list gives each drawn look its picture\'s thumb address, from the package the current character is listed with', withDir(async (dir, fake) => {
  fake.avatar = { currentCharacter: 'si', currentAppearance: 'default',
    appearances: [{ id: 'default', name: '默认' }, { id: 'mod_1', name: '模组', kind: 'imported' }], layers: [], hiddenLayers: [] };
  const asked: unknown[] = [];
  fake.thumbs = { urls: (s) => { asked.push(s); return { mod_1: 'agentic-complex-ui://app/characters/si/looks/mod_1.png' }; }, events: silentSource };
  const call = setUp(dir, fake);
  const [si] = ((await call('character.list')) as { value: { appearances: Record<string, unknown>[] }[] }).value;
  assert.deepEqual(si!.appearances, [{ id: 'default', name: '默认', desc: '' },
    { id: 'mod_1', name: '模组', desc: '', kind: 'imported', warnings: [], thumb: 'agentic-complex-ui://app/characters/si/looks/mod_1.png' }]);
  assert.equal(asked.length, 1, 'only the current character is asked');
  const source = asked[0] as { character: string; package: string; overlay: string | null; looks: unknown[] };
  assert.equal(source.character, 'si');
  assert.ok(source.package.startsWith(join(dir, 'library', 'packages', 'si')) && source.package.endsWith('.acchar'), source.package);
  assert.deepEqual(source.looks, [{ id: 'default', kind: undefined }, { id: 'mod_1', kind: 'imported' }]);
}));
