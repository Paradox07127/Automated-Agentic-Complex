// character.*, mmd.* and onboarding.* ops, over fakes of agentd and the tools.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle, type Surface } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AgentdClient } from '../src/main/agentd/client.ts';
import { flushLogs } from '../src/main/log.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import type { ToolResult } from '../src/main/ops/context.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { characterOps, type ImportPicker } from '../src/main/ops/character.ts';
import { catalogPackage, UnloadablePackages } from '../src/main/renderer/unloadable.ts';
import { writeLibrary } from './character-package.ts';
import { opsContext } from './ops-context.ts';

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
  /** The packages the renderer did not load; absent without a renderer. */
  unloadable?: UnloadablePackages;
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
  const ctx = opsContext(dir, { surface, agentd,
    avatar: fake.avatar as AvatarHost | undefined, switcher: fake.switcher, lookThumbs: fake.thumbs,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => { fake.restarts += 1; }, avatar: () => ({ kind: 'stopped' }),
      restartAvatar: () => { fake.avatarRestarts += 1; } },
    library: {
      catalog: join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si', hookCommand: "'py' hooks.py",
      runTool: async (script, args) => { fake.tools.push([script, ...args]); return script === 'model_tool.py' ? { status: 0, stderr: '', last: '{"kind":"package"}' } : fake.tool(args); },
      rosterChanged: () => { fake.rosters += 1; },
      ...(fake.unloadable && { unloadable: (id: string, pkg: string) => fake.unloadable!.of(id, pkg) }),
    } });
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
  incoming_version: '1.2.2', installed_version: null, relation: 'new', installed_imports: { outfits: 0, motions: 0 }, chains_lost: false, own_model: false,
  profile: [], appearances: [], motions: 0, expressions: 0, voice_languages: [], bytes: 9 }]) });

/** `character.import`'s inspection of the picked package, then the install of what it found. */
async function importPicked(call: ReturnType<typeof setUp>): Promise<unknown> {
  const check = await call('character.import', { step: 'inspect', folder: false }) as { value: { ok: boolean; task?: string } };
  if (!check.value.ok) return check.value;
  const install = await call('character.import', { step: 'start', task: check.value.task, items: [{ index: 0, replace: false }] });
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

test('character.list gives her gender from the 性别 field of her game data, none when it says neither or there is none, and the origin of a character made from a model', withDir(async (dir, fake) => {
  fake.tool = () => ({ last: '[]', status: 0, stderr: '' });
  const profile = (value: string) => ({ id: 'x', name: 'x', fields: [{ key: 'basic_0', label: '代号', value: 'x' }, { key: 'basic_1', label: '性别', value }] });
  const withGameData = (id: string) => ({ id, display: { name: { 'zh-Hans': id } }, components: { game_data: { file: 'game-data/profile.json' } } });
  writeLibrary(join(dir, 'library'), [
    { id: 'si', entries: { 'character.json': withGameData('si'), 'game-data/profile.json': profile('女') } },
    { id: 'ming', entries: { 'character.json': withGameData('ming'), 'game-data/profile.json': profile('男') } },
    { id: 'endmin', entries: { 'character.json': withGameData('endmin'), 'game-data/profile.json': profile('■■') } },
    { id: 'cedar', entries: { 'character.json': withGameData('cedar') } },
    { id: 'plain', entries: { 'character.json': { id: 'plain', display: { name: { 'zh-Hans': 'plain' } }, origin: { kind: 'model', base: 'si' } } } },
  ]);
  const call = setUp(dir, fake);
  const listed = (await call('character.list') as { value: Record<string, unknown>[] }).value;
  assert.deepEqual(listed.map((c) => [c.id, c.gender]), [['si', 'female'], ['ming', 'male'], ['endmin', undefined], ['cedar', undefined], ['plain', undefined]]);
  assert.deepEqual(listed.flatMap((c) => ('origin' in c ? [[c.id, c.origin]] : [])), [['plain', { kind: 'model', base: 'si' }]]);
  assert.deepEqual(listed.filter((c) => 'gender' in c).map((c) => c.id), ['si', 'ming']);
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

test('character.list marks a package the renderer did not load with why, until she loads or the catalog names another package file for her', withDir(async (dir, fake) => {
  fake.tool = () => ({ last: '[]', status: 0, stderr: '' });
  const catalog = join(dir, 'library', 'current.json');
  fake.unloadable = new UnloadablePackages(catalogPackage(catalog));
  const call = setUp(dir, fake);
  const marks = async () => Object.fromEntries((await call('character.list') as { value: Record<string, unknown>[] }).value
    .map((c) => [c.id, c.loadFailure ?? null]));
  const aligned = { code: 'load_failed', detail: 'package: entry data is not 16-byte aligned: actor/clips/idle.json' };
  assert.deepEqual(await marks(), { si: null, cedar: null });
  fake.unloadable.follow({ kind: 'failed', id: 'si', reason: aligned.code, detail: aligned.detail });
  // A switch that timed out says nothing of the package.
  fake.unloadable.follow({ kind: 'failed', id: 'cedar', reason: 'switch_timeout' });
  assert.deepEqual(await marks(), { si: aligned, cedar: null });
  // She loads at the next launch.
  fake.unloadable.follow({ kind: 'current', id: 'si' });
  assert.deepEqual(await marks(), { si: null, cedar: null });
  // Another character is shown in her place at launch.
  fake.unloadable.follow({ kind: 'current', id: 'cedar', fallback: { requested: 'si', code: 'pack_rejected' } });
  assert.deepEqual(await marks(), { si: { code: 'pack_rejected' }, cedar: null });
  // A re-import stands under another package file.
  const doc = JSON.parse(readFileSync(catalog, 'utf8')) as { characters: { id: string; package: string }[] };
  const si = doc.characters.find((c) => c.id === 'si')!;
  copyFileSync(join(dir, 'library', si.package), join(dir, 'library', 'packages', 'si', '1.2.2-2.acchar'));
  si.package = 'packages/si/1.2.2-2.acchar';
  writeFileSync(catalog, JSON.stringify(doc));
  assert.deepEqual(await marks(), { si: null, cedar: null });
}));

test('a package imported into a library agentd runs without a character restarts agentd and the renderer', withDir(async (dir, fake) => {
  const call = setUp(dir, fake);
  fake.tool = (args) => (args[0] === 'check' ? checked(args[1]!) : { last: '{}', status: 0, stderr: '' });
  assert.deepEqual(await importPicked(call), { ok: false, reason: 'cancelled', detail: '' });
  fake.picked = '/pkg/si.acchar';
  fake.character = null;
  assert.deepEqual(await importPicked(call), INSTALLED);
  assert.deepEqual(fake.tools.at(-1), ['character_tool.py', 'install', '/pkg/si.acchar', '--library', join(dir, 'library'), '--expect', 'si']);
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
  assert.deepEqual(await call('character.getPlaylist', 'si'), { ok: false, error: { code: 'failed', detail: '角色画面尚未连接' } });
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
