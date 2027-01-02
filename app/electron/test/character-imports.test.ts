// `character.*` and `mmd.*` over fakes of the panels, the tools and the renderer link.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BridgeFailure, handle, type Handler } from '../src/common/bridge.ts';
import type { AvatarHello } from '../src/common/c3.ts';
import { type ImportProgress, ImportTracker } from '../src/common/import-state.ts';
import { PageSession } from '../src/common/page.ts';
import { CharacterSwitch, type SwitchOutcome, type SwitchPorts } from '../src/common/switch.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { i18n } from '../src/common/i18n.ts';
import { flushLogs } from '../src/main/log.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { DropHandover } from '../src/main/handover/drop.ts';
import { Dances } from '../src/main/dances.ts';
import { characterOps, dropImportFiles, finishUndo, handDroppedDance, handDroppedImport, importMotion, type ImportPicker, mmdOps, stopTools } from '../src/main/ops/character.ts';
import type { OpsContext, ToolResult } from '../src/main/ops/context.ts';
import { runAgentdTool } from '../src/main/ops/tools.ts';
import { lastCharacter, pickFolder, type PickKind, saveLastCharacter, savePickFolder } from '../src/main/placement/store.ts';
import { processAlive } from '../src/main/platform/index.ts';
import { catalogPackage, UnloadablePackages } from '../src/main/renderer/unloadable.ts';
import { type Character, Roster } from '../src/main/roster.ts';
import { opsContext, supervisor } from './ops-context.ts';
import { settle, sleep, until } from './wait.ts';
import { listed, writeLibrary } from './character-library.ts';

class Link {
  hello: AvatarHello | null = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 3, capabilities: ['actions'] };
  currentCharacter: string | null = 'si';
  currentAppearance: string | null = 'mod_1';
  appearances = [{ id: 'default', name: '默认' }, { id: 'mod_1', name: '模组', kind: 'imported' }];
  layers = [];
  hiddenLayers = [];
  /** The package she is shown in. */
  body = 'si';
  dressed(character: string): string { return character === this.currentCharacter ? this.body : character; }
}

type Switcher = NonNullable<OpsContext['switcher']> & { busy: boolean; held: boolean; current: string | null };
type Tool = (script: string, args: string[], progress?: (p: ImportProgress) => void, signal?: AbortSignal) => ToolResult | Promise<ToolResult>;

const done = (value: unknown): ToolResult => ({ last: JSON.stringify(value), status: 0, stderr: '' });
const refused = (stderr: string): ToolResult => ({ last: '', status: 2, stderr });
const arg = (args: string[], name: string) => args[args.indexOf(name) + 1]!;

/** `picks`: what the panels answer, in order; `whilePicking` runs while one is open. `restarts`: each restart of agentd or the
 *  renderer, and each load of her changed package, with whether the switch was held. */
function fixture(extra: Partial<OpsContext> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'imports-')), library = join(dir, 'library');
  writeFileSync(join(dir, 'config.json'), '{}');
  const link = new Link();
  const switcher: Switcher = {
    busy: false, held: false, current: 'si',
    get taken() { return this.busy || this.held; },
    prepare: () => { throw new Error('unused'); },
    switchOutcome: async (): Promise<SwitchOutcome> => { throw new Error('unused'); },
    reload: async () => { f.restarts.push(`reload held=${switcher.held}`); },
    imports: new ImportTracker(),
    async hold(body, wait) {
      while (this.busy || this.held) {
        if (!wait || wait.aborted) throw new BridgeFailure('busy', '');
        await sleep(5);
      }
      this.held = true;
      try {
        return await body((id) => this.switchOutcome(id));
      } finally {
        this.held = false;
      }
    },
  };
  const f = { dir, library, link, switcher, tools: [] as string[][], picks: [] as (string[] | string | null)[], asked: [] as Record<string, unknown>[], logged: [] as string[],
    /** What agentd says of the library's characters, by id; `down`: it does not answer. */
    says: {} as Record<string, Partial<Character>>, damaged: [] as string[], outdated: {} as Record<string, boolean>, down: false, whilePicking: () => {}, restarts: [] as string[], rosters: 0, tool: (() => refused('no tool')) as Tool };
  const roster = new Roster({ json: async () => {
    if (f.down) throw new Error('ECONNREFUSED');
    const rows = existsSync(join(library, 'current.json')) ? (JSON.parse(readFileSync(join(library, 'current.json'), 'utf8')) as { characters: { id: string }[] }).characters : [];
    return { status: 200, body: { character: switcher.current, characters: rows.map(({ id }) => {
      const { version, package: file, name, installed_at } = listed(id);
      return f.damaged.includes(id) ? { id, version, package: file, name, installed_at, unreadable: { code: 'invalid_package' }, own_model: false }
        : id in f.outdated ? { id, version, package: file, name, installed_at, unreadable: { code: 'package_of_another_version' }, own_model: f.outdated[id]! } : listed(id, f.says[id]);
    }) } };
  } });
  const pick = async (options: object) => {
    f.asked.push({ ...options });
    f.whilePicking();
    return f.picks.shift() ?? null;
  };
  const picker = { file: pick, folder: pick, filesOrFolder: async (o) => await pick(o) ?? [], saveAs: pick } as ImportPicker;
  const ctx = opsContext(dir, { log: (line: string) => { f.logged.push(line); }, avatar: link as unknown as AvatarHost, switcher,
    agentd: { runtimePath: join(dir, 'agentd', 'ui-runtime.json'), json: async () => ({ status: 200, body: { character: switcher.current } }) } as unknown as OpsContext['agentd'],
    supervisor: supervisor({
      restart: () => { f.restarts.push(`agentd held=${switcher.held}`); },
      restartAvatar: () => {
        f.restarts.push(`avatar held=${switcher.held}`);
        const hello = link.hello;
        link.hello = null;
        setTimeout(() => { link.hello = hello; }, 50);
      } }),
    library: { catalog: join(library, 'current.json'), launched: 'si', hookCommand: '', roster,
      rosterChanged: () => { f.rosters += 1; }, unloadable: () => null,
      runTool: async (script, args, progress, signal) => {
        f.tools.push([script, ...args]);
        return f.tool(script, args, progress, signal);
      } },
    dances: new Dances({ config: { path: join(dir, 'config.json') }, catalog: join(library, 'current.json'),
      limitBytes: () => 5e9, playing: () => [], onChange: () => {}, log: (line) => { f.logged.push(line); },
      runTool: async (script, args, progress, signal) => {
        f.tools.push([script, ...args]);
        return f.tool(script, args, progress, signal);
      } }),
    ...extra });
  const ops = new Map(Object.entries({ ...characterOps(ctx, picker), ...mmdOps(ctx, picker) })), page = new PageSession(() => {});
  return Object.assign(f, { ctx, page,
    /** The tool runs of subcommand `name`. */
    ran: (name: string) => f.tools.filter((t) => t[1] === name),
    call: async (op: string, ...args: unknown[]): Promise<unknown> => {
      const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
      return reply.ok ? reply.value : { error: reply.error.code };
    },
    /** `character.import`, with the paths the preload adds for a drop on the page. */
    import: async (request: unknown, paths?: string[]) =>
      await (ops.get('character.import') as Handler<PageSession>)([request, paths ?? null], page) as Record<string, unknown> & { task: string },
  });
}
type Fixture = ReturnType<typeof fixture>;

/** `test` with a fixture of its own. */
function over(name: string, body: (f: Fixture) => Promise<void>, extra: Partial<OpsContext> = {}, skip: string | false = false) {
  test(name, { skip }, async () => {
    const f = fixture(extra);
    try {
      await body(f);
    } finally {
      // A log write still in flight creates its file while rmSync runs.
      await flushLogs();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

/** A library of `ids`, `def` its default. */
const catalog = (f: Fixture, ids: string[], def = ids[0]) =>
  writeLibrary(f.library, ids.map((id) => ({ id })), { default_character: def });

/** The library after a change that undo can take back. */
function changedLibrary(f: Fixture, revision: number, rows: { id: string }[]): void {
  writeLibrary(f.library, rows, { default_character: rows[0]!.id, revision });
  mkdirSync(join(f.library, '.undo', String(revision)), { recursive: true });
}

/** The library after character_tool's undo of the change that changedLibrary made. */
function undoneLibrary(f: Fixture, revision: number, rows: { id: string }[]): void {
  const kept = join(f.library, '.undo', String(revision - 1)), undone = join(f.library, '.undo', String(revision));
  rmSync(undone, { recursive: true, force: true });
  if (existsSync(kept) && readdirSync(kept, { withFileTypes: true }).some((e) => e.name === 'looks.json' && e.isFile())) {
    mkdirSync(undone);
    renameSync(join(kept, 'looks.json'), join(undone, 'undone.json'));
  }
  writeLibrary(f.library, rows, { default_character: rows[0]!.id, revision });
  rmSync(kept, { recursive: true, force: true });
}

const SCANS = (f: Fixture) => join(f.dir, 'tmp', 'mmd-scan');

/** A library of `id` with her package file, which names the folder her dances are made into. */
const packaged = (f: Fixture, id: string) => {
  catalog(f, [id]);
  mkdirSync(join(f.library, 'packages', id), { recursive: true });
  writeFileSync(join(f.library, 'packages', id, '1.0.0.acchar'), '');
};
/** dance_tool scan's line: two bodies, a face, a camera and the music in the folder it unpacks to. */
function scanned(root: string): ToolResult {
  const at = (name: string) => ({ path: join(root, name), name });
  return done({ ok: true, ignored: [], songs: [{ title: 'ダンス',
    bodies: ['A', 'B'].map((label) => ({ ...at(`${label}.vmd`), label, model: label, duration_s: 220, place_frame: -19, has_morph: true })),
    faces: [{ ...at('lip.vmd'), duration_s: 210, morphs: 5 }], cameras: [{ ...at('cam.vmd'), duration_s: 223, place_frame: null }],
    audio: [at('inst.wav'), at('voice.wav')], stages: [{ ...at('hall.pmx'), model: 'hall.pmx' }], lyrics: [at('song.lrc')], suggested: { body: 0, media: ['A', 'B'].map(() => ({ face: 0, camera: 0, stage: 0, audio: 0, vocal: 1, lyrics: 0, bgm_start_s: -0.633 })) } }] });
}
const PLAN = { songs: [{ song: 0, items: [{ body: 0, title: '-a', faces: [0], camera: 0, stage: 0, audio: 0, bgmStartS: -0.633, vocal: { audio: 1, offsetS: -1, volume: 0.8 }, lyrics: { file: 0, offsetS: 0.5 } },
  { body: 1, title: 'b', faces: [], camera: null, stage: null, audio: 0, bgmStartS: 0.5, vocal: null, lyrics: null }], project: 'ダンス' }] };
type Dance = { source: string; morph: string[]; camera: string | null; bgm: string; bgm_start: number; title: string; role: string };
const planned = (args: string[]) => JSON.parse(readFileSync(arg(args, '--plan'), 'utf8')) as Dance[];

/** The fake dance_tool: scan makes its unpack folder; import names each song by its title, unless `fail` says why not. */
const danceTool = (fail: (dance: Dance) => { reason: string; detail: string } | null = () => null): Tool => (_script, args) => {
  if (args[0] === 'scan') {
    mkdirSync(arg(args, '--unpack-to'));
    return scanned(arg(args, '--unpack-to'));
  }
  if (args[0] === 'bake') return done({ ok: true, folder: '/made' });
  return done({ ok: true, results: planned(args).map((dance) => {
    const failure = fail(dance);
    return failure !== null ? { ok: false, ...failure } : { ok: true, id: 'mmd_1', title: dance.title, duration_s: 220, has_bgm: true, warnings: [] };
  }) });
};
const scan = async (f: Fixture) => {
  f.picks = [[join(f.dir, 'pack.zip')]];
  return await f.call('mmd.scan', { folder: false }) as { ok: boolean; reason?: string; token: string };
};
type Imported = { ok: boolean; reason?: string; actions: { title: string }[]; failed: { title: string; reason: string }[]; left: number };

over('the page hears why a dance tool refused: the reason it printed, or its raw output when it crashed', async (f) => {
  packaged(f, 'si');
  for (const [stderr, reason, detail] of [
    ['{"reason": "unknown_action", "detail": "mmd_1"}\n', 'unknown_action', 'mmd_1'],
    ['{"reason": "unsupported_character", "detail": "text-only"}\n', 'unsupported_character', 'text-only'],
    ['Traceback\nKeyError', 'internal', 'Traceback\nKeyError'],
  ] as const) {
    f.tool = () => refused(stderr);
    assert.deepEqual(await f.call('mmd.detail', 'mmd_1'), { ok: false, reason, detail });
  }
});

over('mmd.importScan imports each body with the chosen face, camera, music and offset, leaves her as she is and deletes the scan', async (f) => {
  packaged(f, 'si');
  let dances: Dance[] = [];
  const tool = danceTool();
  f.tool = (script, args) => {
    if (args[0] === 'import') dances = planned(args);
    return tool(script, args);
  };
  const { token } = await scan(f);
  assert.equal((await f.call('mmd.importScan', { ...PLAN, token: 'other' }) as Imported).reason, 'scan_gone');
  const unpacked = arg(f.tools[0]!, '--unpack-to');
  const reply = await f.call('mmd.importScan', { ...PLAN, token }) as Imported;
  assert.deepEqual([reply.ok, reply.actions.map((a) => a.title)], [true, ['-a', 'b']]);
  assert.deepEqual(dances, [
    { label: 'A', title: '-a', morph: [join(unpacked, 'lip.vmd')], camera: join(unpacked, 'cam.vmd'), start: -0.633, vocal: join(unpacked, 'voice.wav'), vocal_start: -1, vocal_volume: 0.8,
      stage: { path: join(unpacked, 'hall.pmx'), model: 'hall.pmx', name: 'hall.pmx' }, lyrics: join(unpacked, 'song.lrc'), lyrics_start: 0.5 },
    { label: 'B', title: 'b', morph: [], camera: null, start: 0.5, vocal: null, vocal_start: null, vocal_volume: null, stage: null, lyrics: null, lyrics_start: null },
  ].map(({ label, start, ...own }) => ({ ...own, source: join(unpacked, `${label}.vmd`), bgm: join(unpacked, 'inst.wav'), bgm_start: start, project: 'ダンス', role: label })));
  assert.deepEqual([f.restarts, f.switcher.held, existsSync(unpacked)], [[], false, false]);
  await settle();
  assert.deepEqual(f.ran('bake').map((run) => [arg(run, '--character'), run.includes('--action=mmd_1')]), [['si', true], ['si', true]]);
  assert.equal((await f.call('mmd.importScan', { ...PLAN, token }) as Imported).reason, 'scan_gone');
});

over('mmd.setMedia changes what it names of the music and the vocal, with files only from its own panel', async (f) => {
  f.picks = ['/my songs/voice.wav'];
  const { file, name } = await f.call('mmd.pickMedia', 'audio') as { file: string; name: string };
  assert.equal(name, 'voice.wav');
  f.tool = () => done({ ok: true, id: 'mmd_a', title: 'a', duration_s: 1, has_bgm: true, warnings: [] });
  const ran: string[][] = [];
  for (const media of [{ vocal: { file, offsetS: -1.5, volume: 0.5 } }, { bgm: { offsetS: 2 }, vocal: null }]) {
    assert.equal((await f.call('mmd.setMedia', 'mmd_a', media) as Imported).ok, true);
    ran.push(f.ran('media').at(-1)!.slice(4));;
  }
  assert.deepEqual(ran, [['--action=mmd_a', '--vocal=/my songs/voice.wav', '--vocal-start=-1.5', '--vocal-volume=0.5'], ['--action=mmd_a', '--bgm-start=2', '--no-vocal']]);
  for (const media of [{}, { vocal: { file: '/etc/passwd' } }, { vocal: { volume: 5 } }, { bgm: { volume: 1 } }, { bgm: { offsetS: NaN } }]) {
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_a', media), { error: 'bad_args' });
  }
});

over('mmd.setMedia sets how a dance is played: its own camera, its foot IK, its part, its face and its marks', async (f) => {
  f.tool = () => done({ ok: true, id: 'mmd_a', title: 'a', duration_s: 1, has_bgm: true, warnings: [], stage_left_out: [] });
  const ran: string[][] = [];
  for (const media of [{ useCamera: false }, { useCamera: true, footIk: 'off' }, { footIk: 'file' },
    { trim: { from: 1.5, to: 20 }, faceWeight: 0.4 }, { trim: null, marks: [{ t: 3, name: '副歌' }] }]) {
    assert.equal((await f.call('mmd.setMedia', 'mmd_a', media) as Imported).ok, true);
    ran.push(f.ran('media').at(-1)!.slice(5));
  }
  assert.deepEqual(ran, [['--no-use-camera'], ['--use-camera', '--foot-ik=off'], ['--foot-ik=file'],
    ['--trim', '1.5', '20', '--face-weight=0.4'], ['--no-trim', '--marks=[{"t":3,"name":"副歌"}]']]);
  for (const media of [{ useCamera: 1 }, { useCamera: null }, { footIk: 'on' }, { footIk: null }, { trim: { from: 3, to: 2 } }, { faceWeight: 1.2 }, { marks: [{ t: -1, name: '' }] }]) assert.deepEqual(await f.call('mmd.setMedia', 'mmd_a', media), { error: 'bad_args' });
});

over('the camera of a dance is switched at once where it is shown, and back when that is not saved', async (f) => {
  const seen: unknown[] = [], kept = { shot: 'half', fov: 24, turn: 180, tilt: 10, zoom: 0.8, pan: [0.1, 0], aspect: 1.2 };
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ dance_lists: { views: { mmd_a: kept } } }));
  Object.assign(f.link, { actionProgress: { id: 'mmd_a' }, controlAction: async (c: unknown) => { seen.push(['desk', c]); } });
  f.ctx.preview = { camera: (id: string, on: boolean) => { seen.push([id, on]); } } as unknown as NonNullable<OpsContext['preview']>;
  f.tool = () => {
    seen.push('saved');
    return done({ ok: true, id: 'mmd_a', title: 'a', duration_s: 1, has_bgm: true, warnings: [], stage_left_out: [] });
  };
  await f.call('mmd.setMedia', 'mmd_a', { useCamera: true });
  assert.deepEqual(seen, [['mmd_a', true], ['desk', { op: 'camera', on: true }], 'saved']);
  seen.length = 0;
  await f.call('mmd.setMedia', 'mmd_b', { useCamera: false });
  assert.deepEqual(seen, [['mmd_b', false], 'saved'], 'the desktop plays another dance');
  f.tool = () => refused('no');
  seen.length = 0;
  await f.call('mmd.setMedia', 'mmd_a', { useCamera: false });
  assert.deepEqual(seen.filter((s) => (s as unknown[])[0] === 'mmd_a'), [['mmd_a', false], ['mmd_a', true]]);
  assert.deepEqual(seen.filter((s) => (s as unknown[])[0] === 'desk'), [['desk', { op: 'view', view: kept }], ['desk', { op: 'camera', on: true }]], 'without its own, from the place saved now');
});

over('a stage picked anywhere is one of the song\'s to import with, and one of its own panel changes a dance\'s', async (f) => {
  const tool = danceTool(), found = (model: string) => ({ path: '/my stages', model, name: model.split('/').at(-1) });
  let dances: (Dance & { stage: object })[] = [];
  f.tool = (script, args) => {
    if (args[0] === 'stages') return done({ ok: true, stages: [found('Hall/hall.pmx'), found('sky.pmx')] });
    if (args[0] === 'media') return done({ ok: true, id: 'mmd_a', title: 'a', duration_s: 1, has_bgm: true, warnings: [], stage_left_out: ['missing_texture:floor.png'] });
    if (args[0] === 'import') dances = planned(args) as typeof dances;
    return tool(script, args);
  };
  const { token } = await scan(f);
  for (const _ of ['once', 'twice']) {
    f.picks = [['/my stages']];
    const reply = await f.call('mmd.pickScanStage', token, 0, true) as { scan: { songs: { stages: { name: string }[] }[] }; stage: number };
    assert.deepEqual([reply.stage, reply.scan.songs[0]!.stages.map((s) => s.name)], [1, ['hall.pmx', 'hall.pmx', 'sky.pmx']]);
  }
  assert.deepEqual(f.asked.at(-1), { ...f.asked.at(-1)!, folder: true, extensions: ['pmx', 'zip'] });
  const items = [{ ...PLAN.songs[0]!.items[0]!, stage: 1 }];
  assert.deepEqual(await f.call('mmd.importScan', { songs: [{ ...PLAN.songs[0]!, items: [{ ...items[0]!, stage: 3 }] }], token }), { ok: false, reason: 'bad_args', detail: 'mmd.importScan' });
  assert.equal((await f.call('mmd.importScan', { songs: [{ ...PLAN.songs[0]!, items }], token }) as Imported).ok, true);
  assert.deepEqual(dances.map((d) => d.stage), [found('Hall/hall.pmx')]);

  f.picks = [['/my stages']];
  const { stages } = await f.call('mmd.pickStage', false) as { stages: { file: string; name: string }[] };
  assert.deepEqual(stages.map((s) => s.name), ['hall.pmx', 'sky.pmx']);
  const ran: string[][] = [];
  for (const media of [{ stage: { file: stages[0]!.file } }, { bgm: { offsetS: 2 }, stage: null }]) {
    const reply = await f.call('mmd.setMedia', 'mmd_a', media) as { action: { stageLeftOut: string[] } };
    assert.deepEqual(reply.action.stageLeftOut, ['missing_texture:floor.png']);
    ran.push(f.ran('media').at(-1)!.slice(4));
  }
  assert.deepEqual(ran, [['--action=mmd_a', '--stage=/my stages', '--stage-model=Hall/hall.pmx'], ['--action=mmd_a', '--bgm-start=2', '--no-stage']]);
  assert.deepEqual(await f.call('mmd.setMedia', 'mmd_a', { stage: { file: '/etc/passwd' } }), { error: 'bad_args' });
  assert.equal((await f.call('mmd.pickStage', false) as Imported).reason, 'cancelled');
});

over('lyrics picked anywhere are one of the song\'s to import with, and those of their own panel, their place and whether they show change a dance\'s', async (f) => {
  const tool = danceTool();
  let dances: { lyrics: string }[] = [];
  f.tool = (script, args) => {
    if (args[0] === 'media') return done({ ok: true, id: 'mmd_a', title: 'a', duration_s: 1, has_bgm: true, warnings: [], stage_left_out: [] });
    if (args[0] === 'import') dances = planned(args) as unknown as typeof dances;
    return tool(script, args);
  };
  const { token } = await scan(f);
  for (const _ of ['once', 'twice']) {
    f.picks = ['/my songs/mine.srt'];
    const reply = await f.call('mmd.pickScanFile', token, 0, 'lyrics') as { scan: { songs: { lyrics: { name: string }[] }[] }; at: number };
    assert.deepEqual([reply.at, reply.scan.songs[0]!.lyrics.map((l) => l.name)], [1, ['song.lrc', 'mine.srt']]);
  }
  assert.deepEqual(f.asked.at(-1)!.extensions, ['lrc', 'srt', 'ass', 'ssa']);
  const items = [{ ...PLAN.songs[0]!.items[0]!, lyrics: { file: 1, offsetS: null } }];
  for (const lyrics of [{ file: 2, offsetS: null }, { file: 0, offsetS: '1' }, 1]) {
    assert.equal((await f.call('mmd.importScan', { songs: [{ ...PLAN.songs[0]!, items: [{ ...items[0]!, lyrics }] }], token }) as Imported).reason, 'bad_args');
  }
  assert.equal((await f.call('mmd.importScan', { songs: [{ ...PLAN.songs[0]!, items }], token }) as Imported).ok, true);
  assert.deepEqual(dances.map((d) => d.lyrics), ['/my songs/mine.srt']);

  f.picks = ['/my songs/new.ass'];
  const { file, name } = await f.call('mmd.pickMedia', 'lyrics') as { file: string; name: string };
  assert.equal(name, 'new.ass');
  const ran: string[][] = [];
  for (const lyrics of [{ file, offsetS: -1 }, { shown: false }, { offsetS: 2, shown: true }, null]) {
    assert.equal((await f.call('mmd.setMedia', 'mmd_a', { lyrics }) as Imported).ok, true);
    ran.push(f.ran('media').at(-1)!.slice(5));
  }
  assert.deepEqual(ran, [['--lyrics=/my songs/new.ass', '--lyrics-start=-1'], ['--no-lyrics-shown'], ['--lyrics-start=2', '--lyrics-shown'], ['--no-lyrics']]);
  for (const lyrics of [{ file: '/etc/passwd' }, { shown: 1 }, { volume: 1 }]) assert.deepEqual(await f.call('mmd.setMedia', 'mmd_a', { lyrics }), { error: 'bad_args' });
});

over('at start and at quit the files unpacked for a dance import that never came are deleted', async (f) => {
  f.tool = danceTool();
  await scan(f);
  assert.equal(readdirSync(SCANS(f)).length, 1);
  dropImportFiles(f.dir);
  assert.equal(existsSync(SCANS(f)), false);
});

over('mmd.importScan leaves out the dances that fail, and says why in the log', async (f) => {
  f.tool = danceTool((dance) => (dance.role === 'A' ? { reason: 'music_unreadable', detail: 'music_unreadable: inst.wav: no' } : null));
  const { token } = await scan(f);
  const reply = await f.call('mmd.importScan', { ...PLAN, token }) as Imported;
  assert.deepEqual([reply.actions.map((a) => a.title), reply.failed, reply.left], [['b'], [{ title: '-a', reason: 'music_unreadable', detail: 'music_unreadable: inst.wav: no' }], 0]);
  assert.deepEqual([f.restarts.length, f.switcher.held, readdirSync(SCANS(f))], [0, false, []]);
  assert.ok(f.logged.some((line) => line.includes('A.vmd failed: music_unreadable: music_unreadable: inst.wav: no')), f.logged.join('\n'));
});

over('a tool that fails as a whole gives its reason to every dance not made', async (f) => {
  const tool = danceTool();
  f.tool = (script, args) => (args[0] === 'import' ? refused('{"reason": "disk_full", "detail": "needs 9 MB"}\n') : tool(script, args));
  const { token } = await scan(f);
  const reply = await f.call('mmd.importScan', { ...PLAN, token }) as Imported;
  assert.deepEqual([reply.actions, reply.failed.map((x) => [x.title, x.reason]), reply.left], [[], [['-a', 'disk_full'], ['b', 'disk_full']], 0]);
  assert.deepEqual([f.restarts.length, readdirSync(SCANS(f))], [0, []]);
});

over('mmd.stopImport and 舞蹈 turned off end an import of many once the batch under way is in; none of its dances is lost', async (f) => {
  const many = { songs: Array.from({ length: 25 }, (_, song) => ({ ...PLAN.songs[0]!, song, items: [{ ...PLAN.songs[0]!.items[0]!, title: `t${song}` }] })) };
  for (const how of ['stop', 'off'] as const) {
    writeFileSync(join(f.dir, 'config.json'), '{}');
    f.tools.length = f.restarts.length = 0;
    const tool = danceTool();
    f.tool = async (script, args, _progress, signal) => {
      if (args[0] === 'scan') {
        const line = JSON.parse((await tool(script, args)).last) as { songs: object[] };
        return done({ ...line, songs: many.songs.map(() => line.songs[0]) });
      }
      if (f.ran('import').length === 1) {
        if (how === 'off') writeFileSync(join(f.dir, 'config.json'), '{"plugins":{"dance":false}}');
        return tool(script, args);
      }
      // A refused second import must not take the stop button away from the first.
      const other = await scan(f);
      assert.equal((await f.call('mmd.importScan', { ...many, token: other.token }) as Imported).reason, 'busy');
      await f.call('mmd.stopImport');
      return signal!.aborted ? refused('') : tool(script, args);
    };
    const { token } = await scan(f);
    const reply = await f.call('mmd.importScan', { ...many, token }) as Imported;
    assert.deepEqual([reply.actions.length, reply.failed, reply.left, f.restarts.length, f.ran('import').length], how === 'stop' ? [20, [], 5, 0, 2] : [10, [], 15, 0, 1]);
  }
});

over('a picker opens where the last one of its kind picked, music in the dances\' folder before its first, and by default when that is gone', async (f) => {
  const dances = join(f.dir, 'dances'), music = join(f.dir, 'music');
  mkdirSync(dances);
  mkdirSync(music);
  savePickFolder(f.dir, 'dance', [join(dances, 'a.vmd'), join(f.dir, 'b.vmd')]);
  const folders = (...kinds: PickKind[]) => Promise.all(kinds.map((kind) => pickFolder(f.dir, kind)));
  assert.deepEqual(await folders('dance', 'music', 'mod'), [dances, dances, undefined]);
  savePickFolder(f.dir, 'music', [join(music, 'a.mp3')]);
  savePickFolder(f.dir, 'dance', []);
  assert.deepEqual(await folders('dance', 'music'), [dances, music]);
  rmSync(dances, { recursive: true });
  assert.deepEqual(await folders('dance'), [undefined]);
});

over('舞蹈 turned off while a dance panel is open runs no tool on what was picked', async (f) => {
  f.tool = danceTool();
  for (const [op, ...args] of [['mmd.scan', { folder: false }], ['mmd.pickMedia', 'audio'], ['mmd.pickStage', false], ['mmd.pickScanFile', 0, 'audio'], ['mmd.pickScanStage', 0, false]]) {
    writeFileSync(join(f.dir, 'config.json'), '{}');
    f.whilePicking = () => {};
    const { token } = await scan(f);
    if ((op as string).startsWith('mmd.pickScan')) args.unshift(token);
    f.whilePicking = () => writeFileSync(join(f.dir, 'config.json'), '{"plugins":{"dance":false}}');
    f.picks = op === 'mmd.scan' || (op as string).endsWith('Stage') ? [['/b.zip']] : ['/song.mp3'];
    assert.equal((await f.call(op as string, ...args) as Imported).reason, 'plugin_off', op as string);
  }
  assert.deepEqual([f.ran('scan').length, f.tools.length, f.switcher.held, readdirSync(SCANS(f))], [5, 5, false, []]);
});

over('舞蹈 turned off while a dance tool reads files keeps no scan, and no dance is changed or handed to its page after', async (f) => {
  f.tool = (script, args) => {
    writeFileSync(join(f.dir, 'config.json'), '{"plugins":{"dance":false}}');
    return args[0] === 'inspect' ? done({ kind: 'dance' }) : danceTool()(script, args);
  };
  assert.equal((await scan(f)).reason, 'plugin_off');
  assert.deepEqual(readdirSync(SCANS(f)), []);
  const { task } = await f.import({ step: 'inspect', drop: handDroppedImport(f.ctx, ['/dance.zip']) });
  assert.equal((await f.import({ step: 'start', task, indices: [0], as: 'dance' })).reason, 'plugin_off');
  f.tools.length = 0;
  for (const [op, ...args] of [['mmd.rename', 'mmd_1', 'b'], ['mmd.remove', 'mmd_1'], ['mmd.restore', 'mmd_1']] as const)
    assert.equal((await f.call(op, ...args) as Imported).reason, 'plugin_off', op);
  assert.deepEqual(f.tools, []);
});

over('her character can be switched while a file panel is open; what is picked then is not put on the one she became', async (f) => {
  const held: boolean[] = [];
  const pick = () => f.call('character.outfitFolder', 'si', 'mod_1') as Promise<Imported & { error?: string }>;
  f.link.currentCharacter = 'si';
  f.whilePicking = () => {
    held.push(f.switcher.held);
    f.link.currentCharacter = 'birch';
  };
  f.picks = ['/a.fbx'];
  assert.equal((await pick()).error, 'character_changed');
  [f.picks, f.link.currentCharacter] = [[null], 'si'];
  assert.equal((await pick()).reason, 'cancelled');
  assert.deepEqual([held.includes(true), f.tools], [false, []]);
});

over('an older mmd.scan that ends after a newer one leaves the newer the page shows', async (f) => {
  const started = Promise.withResolvers<void>(), first = Promise.withResolvers<void>();
  f.tool = async (...a) => {
    if (f.tools.length === 1) {
      started.resolve();
      await first.promise;
    }
    return danceTool()(...a);
  };
  const older = scan(f);
  await started.promise;
  const { token } = await scan(f);
  first.resolve();
  assert.equal((await older).reason, 'cancelled');
  assert.equal((await f.call('mmd.importScan', { ...PLAN, token }) as Imported).ok, true);
});

over('mmd.scan of a drop reads only the files the shell handed over, once', async (f) => {
  f.tool = danceTool();
  const token = handDroppedDance(f.ctx, ['/a.vmd', '/song.mp3']);
  assert.equal((await f.call('mmd.scan', { drop: '/etc/passwd' }) as Imported).reason, 'cancelled');
  assert.equal((await f.call('mmd.scan', { drop: token }) as Imported).ok, true);
  assert.equal((await f.call('mmd.scan', { drop: token }) as Imported).reason, 'cancelled');
  assert.deepEqual(f.tools.map((t) => [arg(t, '--source'), arg(t, '--extra')]), [['/a.vmd', '/song.mp3']]);
  assert.deepEqual(f.asked, [], 'no panel opens');
});

over('mmd.scan names the folder picked, and no folder for files or for several at once', async (f) => {
  f.tool = danceTool();
  const folder = join(f.dir, '舞蹈 合集.v2');
  mkdirSync(folder);
  const file = join(folder, 'a.vmd');
  writeFileSync(file, '');
  const named: unknown[] = [];
  for (const picked of [[folder], [file], [folder, file]]) {
    f.picks = [picked];
    named.push((await f.call('mmd.scan', { folder: true }) as { folder: string | null }).folder);
  }
  assert.deepEqual(named, ['舞蹈 合集.v2', null, null]);
});

over('character.removeOutfit moves a remembered look on it to her first appearance, drops its switches and keeps all others', async (f) => {
  catalog(f, ['si', 'cedar']);
  writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ last_appearance: { si: 'mod_1', cedar: 'mod_1' } }));
  f.tool = () => done({ ok: true });
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ mod_settings: { si: { mod_1: { a: 1 }, mod_2: { a: 1 } }, cedar: { mod_1: { a: 1 } } } }));
  assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_1'), { ok: true, appearance: { id: 'mod_1' } });
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')).last_appearance, { si: 'default', cedar: 'mod_1' });
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'config.json'), 'utf8')), { mod_settings: { si: { mod_2: { a: 1 } }, cedar: { mod_1: { a: 1 } } } });
  assert.equal(f.restarts.length, 1);
});

over('an edit or a list meant for a character no longer current is refused and runs nothing', async (f) => {
  for (const [op, ...args] of [['removeMotion', 'm'], ['renameMotion', 'm', '慢舞'], ['listImportedMotions'], ['addHerMotion', 'gm-0123456789abcdef', 'a bow']]) {
    assert.equal((await f.call(`character.${op}`, 'cedar', ...args) as Imported).reason, 'character_changed', op);
  }
  assert.deepEqual(await f.call('character.removeOutfit', 'cedar', 'mod_1'), { error: 'character_changed' });
  assert.deepEqual(f.tools, []);
  assert.equal(readFileSync(join(f.dir, 'config.json'), 'utf8'), '{}');
}, { agentd: { json: async () => ({ status: 200, body: { character: 'si' } }) } as unknown as OpsContext['agentd'] });

type Listed = { id: string; name: string; damaged?: boolean; loadFailure?: { code: string } }[];

over('character.list names every character though one package is broken, and says why the renderer did not load another', async (f) => {
  const path = catalog(f, ['si', 'cedar', 'birch']), unloadable = new UnloadablePackages(catalogPackage(path));
  f.ctx.library!.unloadable = (id, pkg) => unloadable.of(id, pkg);
  f.tool = () => done([]);
  f.damaged = ['cedar'];
  unloadable.follow({ kind: 'failed', id: 'birch', reason: 'pack_rejected' });
  const shown = async () => (await f.call('character.list') as Listed).map((c) => [c.id, c.name, c.damaged ?? false, c.loadFailure?.code]);
  assert.deepEqual(await shown(), [['si', 'si', false, undefined], ['cedar', 'cedar', true, undefined], ['birch', 'birch', false, 'pack_rejected']]);
  unloadable.follow({ kind: 'current', id: 'birch' });
  assert.equal((await shown())[2]![3], undefined, 'gone once she loads');
});

over('no one switches to a damaged character; while agentd is down its last list stands with what the library holds now', async (f) => {
  catalog(f, ['si', 'cedar', 'birch']);
  f.damaged = ['cedar'];
  const shown = async () => (await f.call('character.list') as Listed).map((c) => [c.id, c.damaged ?? false]);
  assert.deepEqual(await shown(), [['si', false], ['cedar', true], ['birch', false]]);
  assert.deepEqual(await f.call('character.switchTo', 'cedar'), { ok: false, stage: null, reason: 'invalid_package' });
  f.damaged = [];
  f.outdated = { cedar: false, birch: true };
  assert.deepEqual((await f.call('character.list') as Listed).map((c) => (c as { outdated?: string }).outdated), [undefined, 'import', 'rebuild']);
  assert.deepEqual(await f.call('character.switchTo', 'cedar'), { ok: false, stage: null, reason: 'package_of_another_version' });
  f.damaged = ['cedar'];
  f.outdated = {};
  await shown();
  f.down = true;
  catalog(f, ['si', 'cedar', 'aster']);
  assert.deepEqual(await shown(), [['si', false], ['cedar', true], ['aster', false]]);
  assert.deepEqual(f.tools, [], 'no tool runs to learn it');
});

over('character.list names the outfits of hers that her package lacks, whether their mod folder is kept, and the one she wore last', async (f) => {
  catalog(f, ['si']);
  const outfit = (id: string, folder: boolean) => ({ id, name: id, created_at: '2026-12-01T00:00:00Z', folder });
  f.says.si = { outfits: [outfit('mod_1', true), outfit('mod_rain', true), outfit('mod_ink', false)] };
  const listed = async () => (await f.call('character.list') as { missingOutfits?: unknown; lostLook?: string }[])[0]!;
  assert.deepEqual((await listed()).missingOutfits,
    [{ id: 'mod_rain', name: 'mod_rain', folder: true }, { id: 'mod_ink', name: 'mod_ink', folder: false }]);
  for (const [worn, lost] of [['mod_1', undefined], ['summer', 'summer']] as const) {
    writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ last_appearance: { si: worn } }));
    assert.equal((await listed()).lostLook, lost, 'the look she wore last, once her package lacks it');
  }
});

over('a model of the user\'s worn as a look is one of her looks and no character; taken away or undone while she wears it, she keeps it until it is gone, then changes back', async (f) => {
  writeLibrary(f.library, [{ id: 'si' }, { id: 'robe', name: '袍子', worn_by: 'si' }, { id: 'cedar' }], { default_character: 'si' });
  Object.assign(f.says, { si: { appearances: [{ id: 'default', name: '默认' }, { id: 'summer' }] }, robe: { name: '袍子', worn_by: 'si', installed_at: 5 } });
  const wears = (body: string) => {
    Object.assign(f.link, body === 'si' ? { body, currentAppearance: 'default', appearances: [{ id: 'default', name: '默认' }] } : { body, currentAppearance: body, appearances: [] });
    writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ last_appearance: { si: f.link.currentAppearance } }));
  };
  const remembered = () => (JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')) as { last_appearance: Record<string, string> }).last_appearance;
  f.switcher.reload = async () => { f.restarts.push(remembered().si ?? 'her own'); wears(remembered().si ?? 'si'); };
  wears('robe');
  const rows = await f.call('character.list') as { id: string; appearances: { id: string; name: string; ownModel?: boolean }[] }[];
  assert.deepEqual(rows.map((r) => r.id), ['si', 'cedar']);
  assert.deepEqual(rows[0]!.appearances.map((a) => [a.id, a.name, a.ownModel === true]), [['default', '默认', false], ['summer', 'summer', false], ['robe', '袍子', true]]);

  f.tool = (_script, [name]) => done(name === 'last-change' ? { change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'robe', name: '袍子', kind: 'imported' }] } }
    : { revision: 2, ids: ['si', 'cedar'], characters: ['robe'], motions: [] });
  await f.call('character.listImportedMotions', 'si');
  assert.equal(arg(f.ran('list')[0]!, '--character'), 'robe', 'a motion is made for the body she has');
  const order: string[] = [], tool = f.tool;
  f.tool = (script, args) => {
    order.push(`${args[0]} in ${f.link.body}, ${remembered().si} remembered`);
    if (args[0] === 'remove') changedLibrary(f, 2, [{ id: 'si' }, { id: 'cedar' }]);
    return tool(script, args);
  };
  const removes = f.tool;
  f.tool = () => refused('package_busy: in use\n');
  assert.deepEqual(await f.call('character.removeOutfit', 'si', 'robe'), { error: 'package_busy' });
  assert.deepEqual([remembered(), f.restarts], [{ si: 'robe' }, []], 'a removal refused leaves it on her');
  f.tool = removes;
  f.tools.length = 0;
  writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ mod_settings: { si: { robe: { hat: 1 }, summer: { hat: 1 } } } }));
  assert.deepEqual(await f.call('character.removeOutfit', 'si', 'robe'), { ok: true, appearance: { id: 'robe' } });
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'config.json'), 'utf8')), { mod_settings: { si: { summer: { hat: 1 } } } });
  assert.deepEqual([order, f.restarts, f.ran('remove').map((t) => [t[0], t[2]])], [['remove in robe, robe remembered'], ['her own'], [['character_tool.py', 'robe']]]);

  // Undo of that removal: its switches and she in it are back, and what the user set for her other look since stays.
  const withRobe = [{ id: 'si' }, { id: 'robe', name: '袍子', worn_by: 'si' }, { id: 'cedar' }];
  const config = join(f.dir, 'config.json'), summer = { hat: 0 };
  writeFileSync(config, JSON.stringify({ mod_settings: { si: { summer } } }));
  let kind = 'removed';
  f.tool = (_script, [name]) => {
    if (name === 'last-change') return done({ change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'robe', name: '袍子', kind }] } });
    order.push(`undo in ${f.link.body}, ${remembered().si} remembered`);
    const revision = (JSON.parse(readFileSync(join(f.library, 'current.json'), 'utf8')) as { revision: number }).revision + 1;
    undoneLibrary(f, revision, kind === 'removed' ? withRobe : [{ id: 'si' }, { id: 'cedar' }]);
    return done({ revision, ids: ['si', 'cedar'], characters: ['robe'] });
  };
  assert.deepEqual(await f.call('character.undo', 'abc'), { ok: true });
  assert.deepEqual([JSON.parse(readFileSync(config, 'utf8')).mod_settings, f.link.body], [{ si: { summer, robe: { hat: 1 } } }, 'robe']);

  // Undo of its import: she changes back, and its switches go.
  kind = 'imported';
  const undoes = f.tool, edited = readFileSync(config, 'utf8');
  f.restarts.length = 0;
  f.tool = (script, args) => (args[0] === 'undo' ? refused('package_busy: in use\n') : undoes(script, args));
  assert.equal((await f.call('character.undo', 'abc') as Installed).ok, false);
  assert.deepEqual([remembered(), f.restarts], [{ si: 'robe' }, []], 'an undo refused leaves it on her');
  f.tool = undoes;
  const ran = order.length;
  writeFileSync(config, '{');
  assert.deepEqual(await f.call('character.undo', 'abc'), { error: 'op_failed' });
  assert.deepEqual([remembered(), order.length], [{ si: 'robe' }, ran], 'switches that cannot be put back refuse the undo');
  writeFileSync(config, edited);
  assert.deepEqual(await f.call('character.undo', 'abc'), { ok: true });
  assert.deepEqual([order.at(-1), f.switcher.current, f.restarts, f.link.body, JSON.parse(readFileSync(config, 'utf8')).mod_settings], ['undo in robe, robe remembered', 'si', ['her own'], 'si', { si: { summer } }]);
});

/** character_tool's check of three packages, of another one it cannot read, and the request that inspected them. */
function packages(f: Fixture) {
  catalog(f, ['si', 'birch']);
  const row = (id: string, installed: string | null, relation: string) => ({ source: `/${id}.acchar`, id, name: id, incoming_version: '2.0.0',
    installed_version: installed, installed_package: installed && `packages/${id}/${installed}.acchar`, relation, installed_imports: { outfits: 0, motions: 0 }, outfits_left: [], own_model: false,
    profile: [], appearances: [], motions: 0, expressions: 0, voice_languages: [], bytes: 9 });
  const rows: Record<string, unknown>[] = [row('aster', null, 'new'), row('si', '1.0.0', 'newer'), row('birch', '1.0.0', 'older'),
    { source: '/notes.txt', error: 'unsupported_package_file' }];
  /** The answers to an install, by the package's id. */
  const install: Record<string, ToolResult> = {};
  f.tool = (script, args) => (script === 'model_tool.py' ? done({ kind: 'package' }) : args[0] === 'check' ? done(rows)
    : install[arg(args, '--expect')] ?? done({ revision: 1, ids: [] }));
  const inspect = async () => (await f.import({ step: 'inspect' }, ['/folder'])).task;
  return { rows, install, inspect };
}
type Installed = { ok: boolean; reason?: string; results: { id: string | null; outcome: string; reason?: string; notCarriedOver?: string[] }[] };
const outcomes = (r: Installed) => r.results.map((x) => [x.id, x.outcome, ...(x.reason ? [x.reason] : [])]);

over('character.import installs only the chosen packages, replaces only where asked, and says what a replaced one lost', async (f) => {
  const { install, inspect } = packages(f), task = await inspect();
  install.aster = refused('pack_rejected: host: FAIL exit 78\n');
  install.si = done({ revision: 1, ids: ['si'], not_carried_over: ['雨衣'] });
  const start = { step: 'start', task, items: [{ index: 0, replace: false }, { index: 1, replace: true }, { index: 2, replace: false }] };
  const reply = await f.import(start) as unknown as Installed;
  assert.deepEqual(outcomes(reply), [['aster', 'failed', 'pack_rejected'], ['si', 'installed'], ['birch', 'skipped', 'not_replaced'],
    [null, 'failed', 'unsupported_package_file']]);
  assert.deepEqual(reply.results[1]!.notCarriedOver, ['雨衣']);
  assert.deepEqual(f.ran('install').map((t) => [t[2], arg(t, '--expect'), t.includes('--replace')]),
    [['/aster.acchar', 'aster', false], ['/si.acchar', 'si', true]]);
  assert.equal(arg(f.ran('install')[1]!, '--expect-installed'), 'packages/si/1.0.0.acchar', 'the package the window showed');
  assert.deepEqual([f.rosters, f.restarts, f.switcher.held], [1, ['reload held=true'], false], 'she shows the replaced package');
  assert.equal((await f.import(start)).reason, 'scan_gone', 'an inspection installs once');
});

over('a package file that cannot be read or moved is logged with the words of the system, at the check and at the install', async (f) => {
  const { rows, install, inspect } = packages(f);
  const denied = "file_access_denied: [Errno 13] Permission denied: '/下载/锁.acchar'", held = "file_in_use: [WinError 5] 拒绝访问。: 'C:\\\\a' -> 'C:\\\\b'";
  rows[3] = { source: '/下载/锁.acchar', error: denied };
  install.aster = refused(`${held}\n`);
  const reply = await f.import({ step: 'start', task: await inspect(), items: [{ index: 0, replace: false }] }) as unknown as Installed & { results: { detail?: string }[] };
  assert.deepEqual([reply.results[0]!.reason, `file_in_use: ${reply.results[0]!.detail}`, reply.results[3]!.reason], ['file_in_use', held, denied]);
  for (const line of [`import /下载/锁.acchar failed: ${denied}`, `import /aster.acchar failed: ${held}`]) assert.equal(f.logged.filter((l) => l === line).length, 1, line);
});

over('the folder of an outfit an update would leave behind can be chosen before it, for a character not on the desktop too', async (f) => {
  const { rows, inspect } = packages(f), answer = f.tool;
  rows[1]!.outfits_left = [{ id: 'mod_1', name: '雨衣' }, { id: 'mod_2', name: '水墨' }];
  const task = await inspect();
  let made = false;
  f.tool = (script, args) => (script === 'outfit_tool.py' ? done({ ok: true, made, appearance: { id: 'mod_1', name: '雨衣' }, warnings: [] }) : answer(script, args));
  f.picks = [null, '/mods/rain', '/mods/rain', '/mods/rain'];
  assert.equal((await f.call('character.outfitFolder', 'si', 'mod_1') as Imported).reason, 'cancelled');
  assert.equal((await f.call('character.outfitFolder', 'si', 'mod_1') as Imported).ok, true);
  assert.equal((await f.call('character.outfitFolder', 'birch', 'mod_1') as Imported).ok, true);
  assert.deepEqual(f.ran('import').map((t) => [arg(t, '--character'), arg(t, '--source'), arg(t, '--appearance')]),
    [['si', '/mods/rain', 'mod_1'], ['birch', '/mods/rain', 'mod_1']]);
  assert.deepEqual([f.restarts, f.switcher.held], [[], false], 'her package has it already');
  made = true;
  await f.call('character.outfitFolder', 'si', 'mod_1');
  assert.deepEqual(f.restarts, ['reload held=true']);
  let told = 0;
  f.ctx.preview = { packagesChanged: () => { told += 1; } } as unknown as NonNullable<OpsContext['preview']>;
  f.picks = ['/mods/rain'];
  assert.equal((await f.call('character.outfitFolder', 'birch', 'mod_1') as Imported).ok, true);
  assert.deepEqual([told, f.restarts.length], [1, 1], 'the preview reads the package of one not on the desktop again too');
  rows[1]!.outfits_left = [{ id: 'mod_2', name: '水墨' }];
  assert.equal((await f.import({ step: 'start', task, items: [{ index: 1, replace: true }] })).ok, true, 'the check still stands');
});

over('an install over a package that changed since the window opened is refused once, and says to look again', async (f) => {
  const { install, inspect } = packages(f), task = await inspect();
  install.si = refused('upgrade_base_changed\n');
  const reply = await f.import({ step: 'start', task, items: [{ index: 1, replace: true }] }) as unknown as Installed & { results: { detail?: string }[] };
  assert.deepEqual([outcomes(reply)[1], reply.results[1]!.detail], [['si', 'failed', 'failed'], i18n.t('appMain:shared.staleScan')]);
  assert.deepEqual([f.ran('install').length, f.ran('check').length, f.rosters, f.restarts, f.switcher.held], [1, 1, 0, [], false]);
});

test('two windows cannot install at once, and both show the one import that runs', async () => {
  const sw = new CharacterSwitch({ renderable: () => true, log: () => {} } as unknown as SwitchPorts);
  const a = fixture({ switcher: sw }), b = fixture({ switcher: sw });
  try {
    const first = packages(a), second = packages(b), { tool } = a, tasks = [await first.inspect(), await second.inspect()];
    const start = (f: Fixture, task: string) => f.import({ step: 'start', task, items: [{ index: 0, replace: false }] }) as Promise<unknown> as Promise<Installed & { detail?: string }>;
    let meanwhile: unknown[] = [];
    a.tool = async (...run) => {
      if (run[1][0] === 'install') {
        const refusal = await start(b, tasks[1]!);
        meanwhile = [refusal.ok, refusal.detail, (await b.call('character.importState') as { running: boolean }).running, (await sw.switchOutcome('birch')).kind];
      }
      return tool(...run);
    };
    assert.deepEqual(outcomes(await start(a, tasks[0]!))[0], ['aster', 'installed']);
    assert.deepEqual([meanwhile, b.ran('install')], [[false, i18n.t('appMain:shared.switchingOrImporting'), true, 'failed'], []]);
    await sw.imports.run('package', 'Box', async () => {
      assert.equal((await start(b, tasks[1]!)).detail, i18n.t('appMain:shared.switchingOrImporting'), 'a conversion in the other window');
    });
    assert.deepEqual(outcomes(await start(b, tasks[1]!))[0], ['aster', 'installed'], 'its inspection still stands');
  } finally {
    await flushLogs();
    for (const f of [a, b]) rmSync(f.dir, { recursive: true, force: true });
  }
});

over('a package imported into an empty library starts agentd and the renderer on it', async (f) => {
  const { inspect } = packages(f);
  f.switcher.current = null;
  await f.import({ step: 'start', task: await inspect(), items: [{ index: 0, replace: false }] });
  assert.deepEqual([f.rosters, f.restarts], [1, ['agentd held=true', 'avatar held=true']]);
});

over('a preview asked for while the first import restarts agentd waits for it', async (f) => {
  const { inspect } = packages(f), { roster } = f.ctx.library;
  await roster.agentdIs('running');
  f.switcher.current = null;
  await f.import({ step: 'start', task: await inspect(), items: [{ index: 0, replace: false }] });
  // agentd is asked to stop, and its process has not ended yet.
  f.down = true;
  const preview = roster.preview('aster');
  preview.catch(() => {});
  await sleep(5);
  f.down = false;
  await roster.agentdIs('running');
  assert.notEqual(await preview, null);
});

for (const stopped of [false, true]) {
  over(`a damaged package is replaced as any other, and ${stopped ? 'what she had stopped starts' : 'the character on the screen is left alone'}`, async (f) => {
    const { inspect, rows } = packages(f);
    rows[1]!.damaged = true;
    f.switcher.current = stopped ? 'si' : 'birch';
    if (stopped) for (const child of ['state', 'avatar'] as const) f.ctx.supervisor![child] = () => ({ kind: 'failed' }) as never;
    const reply = await f.import({ step: 'start', task: await inspect(), items: [{ index: 1, replace: true }] }) as unknown as Installed;
    assert.deepEqual([outcomes(reply)[1], f.restarts], [['si', 'installed'], stopped ? ['agentd held=true', 'avatar held=true'] : []]);
    assert.deepEqual(f.ran('install').map((t) => t.slice(2)), [['/si.acchar', '--library', f.library, '--expect', 'si', '--replace', '--expect-installed', 'packages/si/1.0.0.acchar']]);
  });
}

over('a new version of a character the renderer refused starts it again', async (f) => {
  const { inspect } = packages(f);
  f.ctx.agentd = { json: async () => ({ status: 200, body: { character: 'si' } }) } as unknown as OpsContext['agentd'];
  f.switcher.current = null;
  f.ctx.supervisor!.avatar = () => ({ kind: 'failed' }) as never;
  await f.import({ step: 'start', task: await inspect(), items: [{ index: 1, replace: true }] });
  assert.deepEqual(f.restarts, ['avatar held=true']);
});

over('an edit that waited while another character came leaves both as they are', async (f) => {
  catalog(f, ['si', 'birch']);
  const hold = f.switcher.hold;
  f.switcher.hold = function (this: Switcher, ...args: Parameters<typeof hold>) {
    f.link.currentCharacter = 'birch';
    return hold.apply(this, args);
  } as typeof hold;
  assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_a'), { error: 'character_changed' });
  assert.deepEqual([f.tools, f.restarts], [[], []]);
});

const removed = (ids: string[]) => done({ revision: 1, ids });

over('character.removePackage of the current character switches to the default first; a failed switch removes nothing', async (f) => {
  catalog(f, ['aster', 'birch', 'si'], 'birch');
  f.switcher.switchOutcome = async () => ({ kind: 'failed', stage: 'avatar', reason: 'load_failed', detail: 'boom' });
  assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: false, reason: 'load_failed', detail: 'boom' });
  assert.deepEqual(f.tools, []);
  f.switcher.switchOutcome = async (id) => (f.switcher.current = id, { kind: 'switched' });
  f.tool = () => removed(['aster', 'birch']);
  assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
  assert.deepEqual([f.switcher.current, f.ran('remove').map((t) => t[2]), f.restarts], ['birch', ['si'], []]);
  // The default is the one removed: the first other character.
  catalog(f, ['aster', 'birch'], 'birch');
  f.tool = () => removed(['aster']);
  assert.deepEqual(await f.call('character.removePackage', 'birch'), { ok: true });
  assert.equal(f.switcher.current, 'aster');
});

test('character.removePackage removes nothing while no renderer is linked and she is, or may be, the current character', async () => {
  for (const status of [200, 503]) {
    const f = fixture({ agentd: { json: async () => ({ status, body: status === 200 ? { character: 'si' } : null }) } as unknown as OpsContext['agentd'] });
    try {
      catalog(f, ['birch', 'si']);
      const sw = new CharacterSwitch({ agentdRunning: () => true, readAgentd: async () => null, setCharacter: () => false, restartAvatar: () => {},
        persist: () => true, remembered: () => null, renderable: () => true, known: () => true, log: () => {} } as unknown as SwitchPorts);
      if (status === 200) sw.agentdReported('si');
      f.ctx.switcher = sw;
      f.tool = () => removed(['birch']);
      assert.equal((await f.call('character.removePackage', 'si') as Installed).ok, false);
      assert.deepEqual([f.tools, sw.held], [[], false]);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

over('undo puts back what the change took, leaves what the user chose since, and a character it takes out of the library gives way first', async (f) => {
  const config = join(f.dir, 'config.json'), state = join(f.dir, 'state.json'), both = [{ id: 'birch' }, { id: 'si' }, { id: 'robe', worn_by: 'si' }];
  const has = () => [(JSON.parse(readFileSync(config, 'utf8')) as { mod_settings: unknown }).mod_settings,
    (JSON.parse(readFileSync(state, 'utf8')) as { last_appearance: Record<string, string> }).last_appearance.si];
  const user = (mod_settings: object, si: string) => {
    writeFileSync(config, JSON.stringify({ mod_settings }));
    writeFileSync(state, JSON.stringify({ last_appearance: { si } }));
  };
  const { install, inspect } = packages(f), { tool } = f;
  install.si = done({ revision: 2, ids: ['birch', 'si'] });
  let kind = 'edited';
  const packed = (...looks: string[]) => { f.says.si = { appearances: looks.map((id) => ({ id, name: id })) }; };
  f.tool = (script, args) => {
    if (args[0] === 'last-change') return done({ change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'si', name: 'Si', kind }] } });
    if (args[0] === 'install') packed('default', 'mod_1', 'mod_2', 'swim');
    if (args[0] === 'undo') {
      packed('default', 'mod_1', 'mod_2');
      undoneLibrary(f, 3, both);
      return done({ revision: 3, ids: kind === 'imported' ? ['birch'] : ['birch', 'si'], undone: 'abc', characters: ['si'] });
    }
    if (args[0] !== 'check' && args[0] !== 'inspect') changedLibrary(f, 2, both);
    return script === 'outfit_tool.py' ? done({ ok: true, made: true, appearance: { id: 'mod_3', name: '3' } }) : tool(script, args);
  };
  f.link.appearances = [{ id: 'default', name: '默认' }, { id: 'mod_1' }, { id: 'mod_2' }] as typeof f.link.appearances;
  const undo = async () => {
    f.restarts.length = 0;
    assert.deepEqual(await f.call('character.undo', 'abc'), { ok: true });
    assert.deepEqual([f.restarts, f.switcher.held], [['reload held=true'], false]);
    return has();
  };
  const before = { si: { mod_1: { coat: 1 }, mod_2: { hat: 0 } }, birch: { mod_9: { hat: 0 } } };
  const since = { si: { mod_1: { coat: 0 }, mod_2: { hat: 1 } }, birch: { mod_9: { hat: 1 } } };

  packed('default', 'mod_1', 'mod_2');
  for (const [worn, after] of [['mod_2', 'mod_2'], ['robe', 'robe'], ['swim', 'mod_1']] as const) {
    user(before, 'mod_1');
    assert.equal((await f.import({ step: 'start', task: await inspect(), items: [{ index: 1, replace: true }] })).ok, true);
    user(since, worn);
    assert.deepEqual(await undo(), [since, after], `an update, she wears ${worn} since`);
  }

  const { mod_1: _gone, ...others } = since.si;
  for (const [worn, after] of [['default', 'mod_1'], ['mod_2', 'mod_2']] as const) {
    user(before, 'mod_1');
    assert.equal((await f.call('character.removeOutfit', 'si', 'mod_1') as Installed).ok, true);
    assert.deepEqual(has(), [{ ...before, si: { mod_2: { hat: 0 } } }, 'default']);
    user({ ...since, si: others }, worn);
    assert.deepEqual(await undo(), [{ ...since, si: { ...others, mod_1: { coat: 1 } } }, after], `an outfit deleted, she wears ${worn} since`);
  }

  for (const [worn, after] of [['mod_3', 'mod_1'], ['mod_2', 'mod_2']] as const) {
    user(before, 'mod_1');
    f.picks = ['/mods/3'];
    assert.equal((await f.call('character.outfitFolder', 'si', 'mod_3') as Imported).ok, true);
    user({ ...since, si: { ...since.si, mod_3: { hat: 1 } } }, worn);
    assert.deepEqual(await undo(), [since, after], `an outfit imported, she wears ${worn} since`);
  }

  kind = 'imported';
  f.switcher.switchOutcome = async () => ({ kind: 'failed', stage: 'avatar', reason: 'load_failed' });
  assert.deepEqual(await f.call('character.undo', 'abc'), { ok: false, reason: 'load_failed' });
  const undone = f.ran('undo').length;
  f.switcher.switchOutcome = async (id) => (f.switcher.current = id, { kind: 'switched' });
  assert.deepEqual([await f.call('character.undo', 'abc'), f.switcher.current, f.ran('undo').length], [{ ok: true }, 'birch', undone + 1]);
});

over('a removal leaves a look chosen while it runs, for undo too, and the switches of the one removed where undo cannot keep them', async (f) => {
  const config = join(f.dir, 'config.json'), state = join(f.dir, 'state.json'), before = { mod_settings: { si: { mod_1: { coat: 1 }, robe: { hat: 1 } } } };
  const worn = () => (JSON.parse(readFileSync(state, 'utf8')) as { last_appearance: { si?: string } }).last_appearance.si;
  const wear = (si: string) => writeFileSync(state, JSON.stringify({ last_appearance: { si } }));
  const rows = [{ id: 'si' }, { id: 'robe', worn_by: 'si' }];
  Object.assign(f.link, { currentAppearance: 'robe', appearances: [{ id: 'default' }, { id: 'mod_1' }, { id: 'mod_2' }] });
  for (const [id, writable] of [['mod_1', true], ['robe', true], ['mod_1', false]] as const) {
    writeLibrary(f.library, rows, { default_character: 'si', revision: 1 });
    writeFileSync(config, JSON.stringify(before));
    wear(id);
    f.tool = (_script, [name]) => {
      if (name === 'last-change') return done({ change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'si', name: 'Si', kind: 'edited' }] } });
      if (name === 'undo') {
        undoneLibrary(f, 3, rows);
        return done({ revision: 3, ids: ['si'], characters: ['si'] });
      }
      changedLibrary(f, 2, rows);
      // A folder in its place refuses the file.
      if (!writable) mkdirSync(join(f.library, '.undo', '2', 'looks.json'));
      wear('mod_2');
      return done({ ok: true });
    };
    assert.equal((await f.call('character.removeOutfit', 'si', id) as Installed).ok, true);
    assert.deepEqual([worn(), id in (JSON.parse(readFileSync(config, 'utf8')) as typeof before).mod_settings.si], ['mod_2', !writable], id);
    assert.deepEqual(await f.call('character.undo', 'abc'), { ok: true });
    assert.deepEqual([worn(), JSON.parse(readFileSync(config, 'utf8')).mod_settings], ['mod_2', before.mod_settings], `${id} undone`);
    rmSync(join(f.library, '.undo'), { recursive: true, force: true });
  }
});

over('an undo that fails or is cut off leaves the switches and the look as they were until the library is changed back, and the next start puts them back after', async (f) => {
  const config = join(f.dir, 'config.json'), state = join(f.dir, 'state.json'), rows = [{ id: 'si' }], undone = join(f.library, '.undo', '3', 'undone.json');
  const user = (si: object, worn: string) => {
    writeFileSync(config, JSON.stringify({ mod_settings: { si } }));
    writeFileSync(state, JSON.stringify({ last_appearance: { si: worn } }));
  };
  const has = () => [(JSON.parse(readFileSync(config, 'utf8')) as { mod_settings: Record<string, unknown> }).mod_settings.si,
    (JSON.parse(readFileSync(state, 'utf8')) as { last_appearance: Record<string, string> }).last_appearance.si];
  const now = { mod_2: { hat: 1 }, mod_3: { hat: 1 } }, back = { mod_1: { coat: 1 }, mod_2: { hat: 1 } };
  const start = () => finishUndo(f.ctx.config, join(f.library, 'current.json'));
  const undoing = (undo: () => ToolResult | Promise<ToolResult>) => {
    rmSync(join(f.library, '.undo'), { recursive: true, force: true });
    changedLibrary(f, 2, rows);
    writeFileSync(join(f.library, '.undo', '2', 'looks.json'), JSON.stringify([{ character: 'si', look: { id: 'mod_1', switches: { coat: 1 }, wears: 'mod_2' }, wore: 'mod_1' },
      { character: 'si', looks: ['default', 'mod_2'], wore: 'mod_2' }, { character: 'si', look: { id: 'mod_3', wears: 'mod_3' }, wore: 'swim' }]));
    user(now, 'mod_3');
    f.switcher.held = false;
    f.tool = (_script, [name]) => (name === 'undo' ? undo() : done({ change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'si', name: 'Si', kind: 'edited' }] } }));
    return f.call('character.undo', 'abc');
  };

  assert.deepEqual(await undoing(() => refused('package_busy: in use\n')), { ok: false, reason: 'package_busy', detail: 'in use' });
  assert.deepEqual(has(), [now, 'mod_3']);

  // The app ends while the tool runs: nothing after it in the op does.
  for (const made of [false, true]) {
    const { promise: running, resolve } = Promise.withResolvers<void>();
    void undoing(() => {
      if (made) undoneLibrary(f, 3, rows);
      resolve();
      return new Promise(() => {});
    });
    await running;
    assert.deepEqual(has(), [now, 'mod_3'], `cut off, library changed back: ${made}`);
    start();
    assert.deepEqual(has(), made ? [back, 'mod_1'] : [now, 'mod_3'], `started again, library changed back: ${made}`);
  }

  // It is put back once: what the user sets after that stays.
  user(now, 'mod_3');
  start();
  assert.deepEqual([has(), existsSync(undone)], [[now, 'mod_3'], false]);

  assert.deepEqual(await undoing(() => {
    undoneLibrary(f, 3, rows);
    return done({ revision: 3, ids: ['si'], characters: ['si'] });
  }), { ok: true });
  assert.deepEqual([has(), existsSync(undone)], [[back, 'mod_1'], false]);

  // config.json cannot be read just then: she loads what the undo made, and the next start puts the rest back.
  f.restarts.length = 0;
  await undoing(() => {
    undoneLibrary(f, 3, rows);
    writeFileSync(config, '{');
    return done({ revision: 3, ids: ['si'], characters: ['si'] });
  });
  assert.deepEqual(f.restarts, ['reload held=true']);
  writeFileSync(config, JSON.stringify({ mod_settings: { si: now } }));
  start();
  assert.deepEqual(has(), [back, 'mod_1']);
});

over('what an undo could not put back is put back once, before the library changes again', async (f) => {
  const config = join(f.dir, 'config.json'), state = join(f.dir, 'state.json'), rows = [{ id: 'si' }], undone = join(f.library, '.undo', '3', 'undone.json');
  const user = (hat: number, worn: string) => {
    writeFileSync(config, JSON.stringify({ ...doc(config), mod_settings: { si: { mod_1: { hat } } } }));
    writeFileSync(state, JSON.stringify({ ...doc(state), last_appearance: { si: worn } }));
  };
  const doc = (file: string) => (statSync(file, { throwIfNoEntry: false })?.isFile() ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, never> : {});
  const has = () => [(doc(config).mod_settings as Record<string, unknown>).si, (doc(state).last_appearance as Record<string, string> | undefined)?.si];
  /** An undo during which `breaks` happens; the switch was 1 and is 2, she wore `swim` and wears `mod_1`. */
  const undo = async (breaks: () => void) => {
    rmSync(join(f.library, '.undo'), { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
    changedLibrary(f, 2, rows);
    writeFileSync(join(f.library, '.undo', '2', 'looks.json'), JSON.stringify([{ character: 'si', look: { id: 'mod_1', switches: { hat: 1 }, wears: 'mod_1' }, wore: 'swim' }]));
    writeFileSync(config, '{}');
    user(2, 'mod_1');
    f.switcher.held = false;
    f.tool = (_script, [name]) => {
      if (name !== 'undo') return done({ change: { id: 'abc', until: 0, bytes: 0, characters: [{ id: 'si', name: 'Si', kind: 'edited' }] } });
      undoneLibrary(f, 3, rows);
      breaks();
      return done({ revision: 3, ids: ['si'], characters: ['si'] });
    };
    return f.call('character.undo', 'abc');
  };
  const removed: unknown[] = [];
  /** A change of the library: what it found put back, or null when its tool did not run. */
  const change = async () => {
    removed.length = f.restarts.length = 0;
    f.switcher.held = false;
    f.tool = (_script, [name]) => {
      if (name === 'remove') removed.push(has());
      return done({});
    };
    const reply = await f.call('character.removeMotion', 'si', 'wave') as { ok: boolean };
    assert.equal(reply.ok === true, removed.length > 0);
    return removed[0] ?? null;
  };
  const start = () => finishUndo(f.ctx.config, join(f.library, 'current.json'));

  // config.json could not be written.
  assert.deepEqual(await undo(() => writeFileSync(config, '{')), { error: 'op_failed' });
  assert.deepEqual([await change(), existsSync(undone)], [null, true], 'a change that would drop it is refused');
  writeFileSync(config, JSON.stringify({ mod_settings: { si: { mod_1: { hat: 2 } } } }));
  assert.deepEqual([await change(), existsSync(undone)], [[{ mod_1: { hat: 1 } }, 'swim'], false]);
  assert.deepEqual(f.restarts, ['reload held=true', 'reload held=true'], 'she changes into the look, then loads what changed');

  // state.json could not: the switches are back, and the user sets them again meanwhile.
  assert.deepEqual(await undo(() => { rmSync(state); mkdirSync(state); }), { error: 'op_failed' });
  assert.deepEqual([has()[0], existsSync(undone)], [{ mod_1: { hat: 1 } }, true]);
  rmSync(state, { recursive: true });
  user(3, 'mod_1');
  start();
  assert.deepEqual([has(), existsSync(undone)], [[{ mod_1: { hat: 3 } }, 'swim'], false]);
});

over('a record of an undo that could not be deleted is not put back again', async (f) => {
  const config = join(f.dir, 'config.json'), state = join(f.dir, 'state.json'), folder = join(f.library, '.undo', '3');
  const start = () => finishUndo(f.ctx.config, join(f.library, 'current.json'));
  const has = () => [config, state].map((file) => { const d = JSON.parse(readFileSync(file, 'utf8')) as Record<string, never>; return d.mod_settings ?? d.last_appearance; });
  const user = (hat: number) => [config, state].forEach((file, i) => writeFileSync(file, JSON.stringify({ ...(existsSync(file) && JSON.parse(readFileSync(file, 'utf8')) as object),
    ...(i === 0 ? { mod_settings: { si: { mod_1: { hat } } } } : { last_appearance: { si: 'mod_1' } }) })));
  changedLibrary(f, 2, [{ id: 'si' }]);
  writeFileSync(join(f.library, '.undo', '2', 'looks.json'), JSON.stringify([{ character: 'si', look: { id: 'mod_1', switches: { hat: 1 }, wears: 'mod_1' }, wore: 'swim' }]));
  undoneLibrary(f, 3, [{ id: 'si' }]);
  user(2);
  chmodSync(folder, 0o500);
  try {
    assert.deepEqual([start(), has()], [['si'], [{ si: { mod_1: { hat: 1 } } }, { si: 'swim' }]]);
    user(3);
    assert.deepEqual([start(), has()], [[], [{ si: { mod_1: { hat: 3 } } }, { si: 'mod_1' }]]);
  } finally {
    chmodSync(folder, 0o700);
  }
  start();
  assert.deepEqual([has(), existsSync(join(folder, 'undone.json'))], [[{ si: { mod_1: { hat: 3 } } }, { si: 'mod_1' }], false]);
}, {}, process.platform === 'win32' && 'no read-only folders');

over('no library change drops a record of an undo that cannot be read just now', async (f) => {
  const config = join(f.dir, 'config.json'), undone = join(f.library, '.undo', '3', 'undone.json'), ran: string[] = [];
  changedLibrary(f, 2, [{ id: 'si' }]);
  writeFileSync(join(f.library, '.undo', '2', 'looks.json'), JSON.stringify([{ character: 'si', look: { id: 'mod_1', switches: { hat: 1 }, wears: 'mod_1' }, wore: 'swim' }]));
  undoneLibrary(f, 3, [{ id: 'si' }]);
  writeFileSync(config, JSON.stringify({ mod_settings: { si: { mod_1: { hat: 2 } } } }));
  f.tool = (_script, [name]) => { ran.push(name!); return done({}); };
  chmodSync(undone, 0);
  try {
    assert.deepEqual([(await f.call('character.removeMotion', 'si', 'wave') as { ok: boolean }).ok, ran], [false, []]);
  } finally {
    chmodSync(undone, 0o600);
  }
  f.switcher.held = false;
  await f.call('character.removeMotion', 'si', 'wave');
  assert.deepEqual([ran, (JSON.parse(readFileSync(config, 'utf8')) as { mod_settings: unknown }).mod_settings], [['remove'], { si: { mod_1: { hat: 1 } } }]);
}, {}, process.platform === 'win32' && 'no unreadable files');

over('a motion imported again is on, and one deleted keeps its switch for undo', async (f) => {
  const put: unknown[] = [];
  f.ctx.agentd = { json: async (method: string, path: string, body: unknown) => (method === 'PUT' && put.push([path, body]), { status: 200, body: { character: 'si' } }) } as unknown as OpsContext['agentd'];
  catalog(f, ['aster', 'si'], 'si');
  f.tool = (_script, [name]) => done(name === 'inspect' ? { kind: 'motion' } : { ok: true, action: { id: 'm', title: 'wave', duration_s: 1, has_bgm: false } });
  assert.equal((await f.call('character.removeMotion', 'si', 'm') as Imported).ok, true);
  assert.deepEqual(put, []);
  const { task } = await f.import({ step: 'inspect' }, [join(f.dir, 'wave.fbx')]);
  assert.equal((await f.import({ step: 'start', task, index: 0, as: 'motion', character: 'si', music: false })).ok, true);
  assert.deepEqual(put, [['/behavior/motion_edits', { character_id: 'si', switches: { m: true } }]]);
});

over('while a package is removed no other removal, import, export or motion edit runs', async (f) => {
  const { inspect } = packages(f), task = await inspect(), { tool } = f;
  catalog(f, ['aster', 'si', 'birch'], 'si');
  const refusedMeanwhile: boolean[] = [];
  f.tool = async (...a) => {
    if (a[1][0] !== 'remove') return tool(...a);
    f.picks = ['/out.acchar'];
    for (const reply of [await f.call('character.removePackage', 'birch'), await f.call('character.exportPackage', 'si', []),
      await f.call('character.removeMotion', 'si', 'm'), await f.import({ step: 'start', task, items: [{ index: 0, replace: false }] })]) {
      refusedMeanwhile.push((reply as Installed).ok);
    }
    return removed(['si', 'birch']);
  };
  assert.deepEqual(await f.call('character.removePackage', 'aster'), { ok: true });
  assert.deepEqual(refusedMeanwhile, [false, false, false, false]);
  assert.deepEqual([f.tools.at(-1)![2], f.switcher.held], ['aster', false]);
});

over('removing the last character empties the switch and restarts agentd and the renderer', async (f) => {
  catalog(f, ['si']);
  saveLastCharacter(f.dir, 'si');
  f.tool = () => removed([]);
  f.switcher.emptied = () => { f.switcher.current = null; };
  assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
  assert.equal(lastCharacter(f.dir), undefined, 'reinstalling her later must not switch away from a new first import');
  assert.deepEqual([f.switcher.current, f.restarts], [null, ['agentd held=true', 'avatar held=true']]);
});

over('removing her when the character switched to meanwhile left the library too leaves none in use', async (f) => {
  catalog(f, ['birch', 'si'], 'birch');
  f.switcher.switchOutcome = async (id) => (f.switcher.current = id, { kind: 'switched' });
  f.switcher.emptied = () => { f.switcher.current = null; };
  f.tool = () => removed(['cedar']);
  assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
  assert.deepEqual([f.switcher.current, f.restarts], [null, ['agentd held=true', 'avatar held=true']]);
});

/** agentd that answers a deletion of memories with `status`, 0 for none; `calls` are its deletions. */
function forgetting(status: number, calls: string[]): OpsContext['agentd'] {
  return { json: async (method: string, path: string) => {
    if (method === 'GET') return { status: 200, body: { character: 'si' } };
    calls.push(`${method} ${path}`);
    if (status === 0) throw new Error('test disconnect');
    return { status, body: status === 200 ? { facts_deleted: 1 } : { error: 'delete_incomplete' } };
  } } as unknown as OpsContext['agentd'];
}

const deletions: string[] = [];
over('what she remembers is deleted once she is off the desktop, and then her package with her imports', async (f) => {
  catalog(f, ['aster', 'si'], 'si');
  f.switcher.switchOutcome = async (id) => (deletions.push(`switch ${id}`), f.switcher.current = id, { kind: 'switched' });
  f.tool = () => (deletions.push('remove'), removed(['aster']));
  assert.deepEqual(await f.call('character.removePackage', 'si', true), { ok: true });
  assert.deepEqual(deletions, ['switch aster', 'DELETE /memory?scope=character&character=si', 'remove']);
  assert.deepEqual(f.tools, [['character_tool.py', 'remove', 'si', '--library', f.library, '--forget']]);
  // A package that stays then: her memories are gone all the same, and the page says so.
  f.tool = () => refused('package_busy: in use\n');
  assert.deepEqual(await f.call('character.removePackage', 'aster', true), { ok: false, reason: 'package_busy', detail: 'in use', forgotten: true });
}, { agentd: forgetting(200, deletions) });

for (const [status, code] of [[500, 'delete_incomplete'], [0, 'offline']] as const) {
  over(`a removal whose memories are not deleted (${code}) keeps the package and says why`, async (f) => {
    catalog(f, ['aster', 'si'], 'si');
    assert.deepEqual(await f.call('character.removePackage', 'aster', true), { error: code });
    assert.deepEqual([f.tools, f.switcher.held], [[], false]);
  }, { agentd: forgetting(status, []) });
}

over('a damaged package is removed as any other, though no renderer is up to switch away from her', async (f) => {
  catalog(f, ['si', 'aster'], 'si');
  f.damaged = ['si'];
  f.tool = () => removed(['aster']);
  f.switcher.switchOutcome = async () => ({ kind: 'failed', stage: 'avatar', reason: 'load_failed' });
  assert.deepEqual(await f.call('character.removePackage', 'si', true), { ok: true });
  assert.deepEqual(f.ran('remove').map((t) => t.slice(2)), [['si', '--library', f.library, '--forget']]);
  assert.deepEqual(f.restarts, ['agentd held=true', 'avatar held=true']);
  // With one up she is left first, so agentd no longer speaks as her when her memories go.
  f.restarts.length = 0;
  f.switcher.switchOutcome = async (id) => (f.switcher.current = id, { kind: 'switched' });
  assert.deepEqual([await f.call('character.removePackage', 'si'), f.switcher.current, f.restarts], [{ ok: true }, 'aster', []]);
}, { agentd: forgetting(200, []) });

over('character.exportPackage replaces the chosen file only once the export succeeded, and leaves no partial one', async (f) => {
  catalog(f, ['si']);
  const out = join(f.dir, 'kept.acchar');
  writeFileSync(out, 'old');
  const write = (reply: ToolResult): Tool => (_script, args) => (writeFileSync(arg(args, '--output'), 'new'), reply);
  assert.deepEqual(await f.call('character.exportPackage', 'si', []), { ok: false, reason: 'cancelled' });
  // The panel itself must add the extension, so its overwrite question names the file the export replaces.
  assert.deepEqual(f.asked.map((a) => [a.name, a.extensions]), [['si-1.0.0.acchar', ['acchar']]]);
  for (const [tool, reply, content] of [
    [write(refused('missing_or_escaping_file: character.json\n')), { ok: false, reason: 'missing_or_escaping_file', detail: 'character.json' }, 'old'],
    [write(done({ file: out })), { ok: true, file: out }, 'new'],
  ] as const) {
    f.picks = [out];
    f.tool = tool;
    assert.deepEqual(await f.call('character.exportPackage', 'si', []), reply);
    assert.deepEqual([readFileSync(out, 'utf8'), readdirSync(f.dir).filter((n) => n.startsWith('.')), f.switcher.held], [content, [], false]);
  }
});

over('an export whose name the panel left without .acchar replaces no file the user did not choose', async (f) => {
  catalog(f, ['si']);
  const picked = join(f.dir, 'backup.zip');
  writeFileSync(`${picked}.acchar`, 'another');
  let exported = refused('missing_or_escaping_file: character.json\n');
  f.tool = (_script, args) => {
    assert.throws(() => writeFileSync(`${picked} 2.acchar`, 'another', { flag: 'wx' }), { code: 'EEXIST' }, 'no other program gets the name meanwhile');
    writeFileSync(arg(args, '--output'), 'new');
    return exported;
  };
  f.picks = [picked, picked];
  assert.equal((await f.call('character.exportPackage', 'si', []) as Installed).ok, false);
  assert.equal(existsSync(`${picked} 2.acchar`), false);
  exported = done({});
  assert.deepEqual(await f.call('character.exportPackage', 'si', []), { ok: true, file: `${picked} 2.acchar` });
  assert.deepEqual([readFileSync(`${picked}.acchar`, 'utf8'), readFileSync(`${picked} 2.acchar`, 'utf8')], ['another', 'new']);
  f.picks = [join(f.dir, 'removed', 'backup.zip')];
  assert.match((await f.call('character.exportPackage', 'si', []) as { detail: string }).detail, /ENOENT/, 'the page can say why');
});

over('an export leaves out what the user unticked and nothing a page makes up', async (f) => {
  catalog(f, ['si']);
  const items = [{ kind: 'outfit', id: 'mod_1', name: '夏装' }, { kind: 'music', id: 'mmd_1', name: '极乐净土' }];
  f.tool = (_script, args) => {
    if (args[0] === 'export-list') return done({ items });
    writeFileSync(arg(args, '--output'), 'new');
    return done({});
  };
  assert.deepEqual(await f.call('character.exportContents', 'si'), { ok: true, items });
  f.picks = [join(f.dir, 'out.acchar')];
  await f.call('character.exportPackage', 'si', [{ kind: 'outfit', id: 'mod_1' }, { kind: 'music', id: 'mmd_1' }]);
  assert.deepEqual(f.ran('export')[0]!.filter((a) => a.startsWith('--without')), ['--without=outfit:mod_1', '--without=music:mmd_1']);
  for (const bad of [undefined, [{ kind: 'voice', id: 'x' }], [{ kind: 'dance' }]]) assert.deepEqual(await f.call('character.exportPackage', 'si', bad), { error: 'bad_args' });
});

const MODELS = (f: Fixture) => join(f.dir, 'tmp', 'model-import');
const modelLine = (extra: object = {}) => ({ kind: 'model', format: 'vrm1', members: ['Box.vrm'], member: 'Box.vrm',
  info: { name: 'Box', may_change: false, thumbnail: null }, left_out: [], missing_textures: [], bases: [], base: 'si', ...extra });

over('character.import tells what each dropped file holds and sends each to its own import, never as a kind it does not hold', async (f) => {
  f.tool = (script, args) => {
    if (args[0] === 'scan') return scanned(arg(args, '--unpack-to'));
    if (args[0] !== 'inspect') return done(script === 'outfit_tool.py' ? { ok: true, appearance: { id: 'mod_2', name: 'Mod' } } : { ok: true, action: { id: 'm' } });
    const thumbnail = join(arg(args, '--scratch'), 'thumbnail.png');
    writeFileSync(thumbnail, 'png');
    return done(({ '/Box.vrm': modelLine({ info: { name: 'Box', thumbnail } }), '/walk.glb': modelLine({ also: ['motion', 'dance'] }), '/dance.zip': { kind: 'dance', also: ['outfit'] },
      '/Mod': { kind: 'outfit' } } as Record<string, object>)[args[1]!] ?? { kind: null, error: { code: 'unsupported_model:unknown_file', detail: '' } });
  };
  const drop = handDroppedImport(f.ctx, ['/Box.vrm', '/walk.glb', '/dance.zip', '/Mod', '/notes.txt']);
  const { task, files } = await f.import({ step: 'inspect', drop }) as unknown as { task: string; files: { kind: string; also: string[]; error?: { code: string };
    model: { info: object } }[] };
  assert.deepEqual(files.map((x) => [x.kind, x.also, x.error?.code]), [['model', [], undefined], ['model', ['motion', 'dance'], undefined],
    ['dance', ['outfit'], undefined], ['outfit', [], undefined], [null, [], 'unsupported_model:unknown_file']]);
  assert.deepEqual(files[0]!.model.info, { name: 'Box', mayChange: undefined, thumbnail: `data:image/png;base64,${Buffer.from('png').toString('base64')}` });
  assert.deepEqual(readdirSync(MODELS(f)), [], 'the tools\' files are gone');
  assert.equal((await f.import({ step: 'inspect', drop })).reason, 'cancelled', 'a token is used once');
  f.tools.length = 0;
  for (const [index, as] of [[1, 'motion'], [2, 'outfit'], [3, 'outfit']]) {
    const start = { step: 'start', task, index, as };
    assert.equal((await f.import({ ...start, character: 'aster' })).reason, 'character_changed');
    assert.equal((await f.import({ ...start, character: 'si' })).ok, true);
  }
  const { drop: dances } = await f.import({ step: 'start', task, indices: [2, 1], as: 'dance' });
  assert.equal((await f.call('mmd.scan', { drop: dances }) as Imported).ok, true);
  assert.deepEqual(f.tools.map((t) => [t[0], t[1], arg(t, '--source')]), [['motion_tool.py', 'import', '/walk.glb'], ['outfit_tool.py', 'import', '/dance.zip'], ['outfit_tool.py', 'import', '/Mod'],
    ['dance_tool.py', 'scan', '/dance.zip']]);
  await assert.rejects(f.import({ step: 'start', task, index: 2, as: 'motion', character: 'si' }), /bad_args/);
  assert.equal((await f.import({ step: 'start', task: 'other', index: 0, as: 'motion', character: 'si' })).reason, 'scan_gone');
});

over('cancelling a model\'s conversion ends every process and deletes every file; she can be switched meanwhile', async (f) => {
  const tools = join(f.dir, 'tools');
  mkdirSync(tools);
  catalog(f, ['si', 'aster']);
  // A conversion that never ends, with a process of its own that ignores SIGTERM, holds its pipes and writes while it lives.
  const lives = join(f.dir, 'lives'), pid = join(f.dir, 'pid');
  writeFileSync(join(tools, 'model_tool.mjs'), `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2), scratch = args[args.indexOf('--scratch') + 1];
    if (args[0] === 'inspect') console.log(${JSON.stringify(JSON.stringify(modelLine()))});
    else if (args[0] === 'build') {
      writeFileSync(join(scratch, 'half'), 'x');
      writeFileSync(${JSON.stringify(pid)}, String(process.pid));
      spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log(JSON.stringify({ event: "progress", stage: "textures", fraction: 0.2 })); setInterval(() => require("node:fs").appendFileSync(process.argv[1], "."), 20)', ${JSON.stringify(lives)}],
        { stdio: 'inherit' });
      setInterval(() => {}, 1000);
    }
  `);
  f.tool = (script, args, progress, signal) => runAgentdTool(process.execPath, [], tools, script.replace('.py', '.mjs'), args, progress, signal);
  f.switcher.switchOutcome = async () => ({ kind: 'switched' });
  const { task } = await f.import({ step: 'inspect' }, [join(f.dir, 'Box.vrm')]);
  const start = f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si' });
  const state = async () => await f.call('character.importState') as { running: boolean; stage: string | null };
  assert.ok(await until(10, async () => (await state()).stage === 'textures'));
  assert.ok(await until(10, () => existsSync(lives)));
  assert.deepEqual([f.switcher.held, await f.call('character.switchTo', 'aster')], [false, { ok: true }]);
  assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: true });
  assert.deepEqual([readdirSync(MODELS(f)), processAlive(Number(readFileSync(pid, 'utf8'))), (await state()).running, (await start).reason], [[], false, false, 'cancelled']);
  const written = () => readFileSync(lives).length;
  assert.ok(await until(5, async () => { const before = written(); await sleep(200); return written() === before; }), 'the process the tool started is gone');
  assert.deepEqual(f.ran('install'), []);
});

over('a model comes in as a look of the character it names, or as a new one with what of hers the user ticked', async (f) => {
  catalog(f, ['si']);
  f.tool = (_script, args) => done(args[0] === 'inspect' ? modelLine() : args[0] === 'install' ? { revision: 2, ids: ['si'] }
    : { ok: true, character: 'user_box', name: 'Box', package: arg(args, '--out'), model: '/m', left_out: [] });
  for (const more of [{ look: true }, { copy: ['voice'] }, {}, { materials: true }, { look: true, materials: true }, { physics: true }, { physics: false, garments: true }, { garments: false }]) {
    const { task } = await f.import({ step: 'inspect' }, ['/Box.vrm']);
    assert.equal((await f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si', ...more })).ok, true);
  }
  assert.deepEqual(f.ran('build').map((t) => t.filter((a) => a === '--worn' || a === '--materials' || a.endsWith('physics') || a.endsWith('garments') || a.startsWith('--copy'))),
    [['--worn'], ['--copy=voice'], [], ['--materials'], ['--worn', '--materials'], ['--physics'], ['--no-physics', '--garments'], ['--no-garments']]);
});

over('a rebuilt model installs once no switch is under way, cannot be cancelled then, replaces her and has her load it', async (f) => {
  const kept = join(f.library, 'user', 'si', 'imports', 'model');
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'imports.json'), JSON.stringify({ name: 'Box', member: 'Box.vrm', base: { id: 'cedar' }, physics: true, garments: true }));
  const converted = Promise.withResolvers<void>();
  let meanwhile: unknown[] = [];
  f.tool = async (_script, args) => {
    if (args[0] === 'inspect') return done(modelLine());
    if (args[0] === 'install') {
      meanwhile = [f.switcher.held, (await f.import({ step: 'cancel', task })).ok];
      return done({ revision: 2, ids: ['si'], not_carried_over: ['挥手'] });
    }
    converted.resolve();
    return done({ ok: true, character: 'si', name: 'Box', package: arg(args, '--out'), model: join(arg(args, '--scratch'), 'model'), left_out: [] });
  };
  const { task, files } = await f.import({ step: 'inspect', rebuild: 'si' }) as unknown as { task: string; files: { model: { physics?: boolean; garments?: boolean } }[] };
  assert.deepEqual([files[0]!.model.physics, files[0]!.model.garments], [true, true]);
  assert.deepEqual([f.tools[0]![2], f.tools[0]!.includes('--character=cedar')], [join(kept, 'source.zip'), true]);
  f.switcher.busy = true;
  const start = f.import({ step: 'start', task, index: 0, as: 'model', base: 'cedar', physics: false });
  await converted.promise;
  await sleep(150);
  assert.deepEqual(f.ran('install'), [], 'the install waits for the switch under way');
  f.switcher.busy = false;
  assert.deepEqual(await start, { ok: true, id: 'si', name: 'Box', leftOut: [], notCarriedOver: ['挥手'] });
  const [rebuild] = f.ran('rebuild'), [install] = f.ran('install');
  assert.ok(rebuild!.includes('--no-physics'));
  assert.deepEqual([rebuild![2], install![2], arg(install!, '--model'), install!.includes('--replace')],
    ['si', arg(rebuild!, '--out'), join(arg(rebuild!, '--scratch'), 'model'), true]);
  assert.deepEqual([meanwhile, f.restarts, f.rosters, f.switcher.held, readdirSync(MODELS(f))], [[true, false], ['reload held=true'], 1, false, []]);
});

over('a model and an outfit are rebuilt as they were imported, each stopped by the task of the page', async (f) => {
  catalog(f, ['si']);
  const kept = join(f.library, 'user', 'si', 'imports', 'model');
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'imports.json'), JSON.stringify({ name: 'Box', member: 'Box.vrm', base: { id: 'cedar' }, physics: true, garments: true }));
  let stopped: unknown;
  f.tool = async (script, args, _progress, signal) => {
    if (args[0] === 'install') return done({ revision: 2, ids: ['si'] });
    if (script === 'model_tool.py') return done({ ok: true, character: 'si', name: 'Box', package: arg(args, '--out'), model: '/m', left_out: [] });
    if (arg(args, '--appearance') === 'mod_slow') {
      stopped = f.import({ step: 'cancel', task: 'b' });
      await until(5, () => signal!.aborted);
      return { last: '', status: 1, stderr: '' };
    }
    return done({ ok: true, appearance: { id: 'mod_rain', name: '雨衣' }, warnings: [] });
  };
  assert.deepEqual(await f.import({ step: 'rebuild', task: 'a', character: 'si' }), { ok: true, id: 'si', name: 'Box', leftOut: [] });
  const [model] = f.ran('rebuild');
  assert.deepEqual([model!.includes('--base=cedar'), model!.some((a) => a.endsWith('physics') || a.endsWith('garments'))], [true, false]);
  assert.equal((await f.import({ step: 'rebuild', task: 'a', character: 'si', appearance: 'mod_rain' })).ok, true);
  assert.deepEqual([f.ran('rebuild')[1]!.slice(0, 2), arg(f.ran('rebuild')[1]!, '--appearance')], [['outfit_tool.py', 'rebuild'], 'mod_rain']);
  assert.deepEqual([(await f.import({ step: 'rebuild', task: 'b', character: 'si', appearance: 'mod_slow' })).reason, await stopped, f.switcher.held], ['cancelled', { ok: true }, false]);
  for (const bad of [{ character: '../elsewhere' }, { character: 'si', appearance: '../rain' }]) await assert.rejects(f.import({ step: 'rebuild', task: 'c', ...bad }), /bad_args/);
});

over('the files picked for an import come back as a token before any of them is read', async (f) => {
  catalog(f, ['si']);
  f.picks = [['/Box.vrm'], null];
  const { ok, drop } = await f.import({ step: 'inspect', folder: false });
  assert.deepEqual([ok, typeof drop, f.tools], [true, 'string', []]);
  await f.import({ step: 'inspect', drop });
  assert.deepEqual(f.tools.map((t) => t.slice(0, 3)), [['model_tool.py', 'inspect', '/Box.vrm']]);
  assert.equal((await f.import({ step: 'inspect', folder: false })).reason, 'cancelled');
});

over('one song inspected with one motion is its music; the page drops it or picks another, and beside a dance it is the dance\'s', async (f) => {
  f.tool = (_script, args) => (args[0] === 'inspect' ? done(args[1]!.endsWith('.glb') ? modelLine({ also: ['motion', 'dance'] })
    : { kind: args[1]!.endsWith('.bvh') ? 'motion' : 'dance' }) : done({ ok: true, action: { id: 'm' } }));
  type Files = { task: string; files: { file: string; bgm?: string }[] };
  const inspect = async (...paths: string[]) => await f.import({ step: 'inspect' }, paths) as unknown as Files;
  const told = async (...paths: string[]) => (await inspect(...paths)).files.map((x) => [x.file, x.bgm]);
  assert.deepEqual(await told('/song.mp3', '/walk.glb'), [['walk.glb', 'song.mp3']]);
  assert.deepEqual(await told('/song.mp3', '/walk.bvh', '/a.vmd'), [['walk.bvh', undefined], ['a.vmd', undefined], ['song.mp3', undefined]]);
  assert.deepEqual(await told('/song.mp3', '/b.wav', '/walk.bvh'), [['walk.bvh', undefined], ['song.mp3', undefined], ['b.wav', undefined]]);
  const { task } = await inspect('/walk.bvh', '/song.mp3');
  const start = async (music: boolean) => {
    assert.equal((await f.import({ step: 'start', task, index: 0, as: 'motion', character: 'si', music })).ok, true);
    const [, , ...args] = f.ran('import').at(-1)!;
    return args.includes('--bgm') ? arg(args, '--bgm') : null;
  };
  assert.equal(await start(true), '/song.mp3');
  assert.equal(await start(false), null);
  f.picks = [null, '/other.flac'];
  assert.equal((await f.import({ step: 'music', task, index: 0 })).reason, 'cancelled');
  assert.deepEqual(await f.import({ step: 'music', task, index: 0 }), { ok: true, bgm: 'other.flac' });
  assert.equal(await start(true), '/other.flac');
});

over('each ticked motion of a file becomes an action, one that fails leaves the others, and she reloads once', async (f) => {
  const takes = ['Idle', 'Wave', 'Walk'].map((name, index) => ({ index, name, duration_s: 1 }));
  f.tool = (_script, args) => (args[0] === 'inspect' ? done({ kind: 'motion', takes }) : args.includes('--take=0') ? refused('{"reason": "too_long", "detail": ""}\n') : done({ ok: true, action: { id: 'm' } }));
  const { task } = await f.import({ step: 'inspect' }, ['/moves.glb']);
  const start = (ticked: number[]) => f.import({ step: 'start', task, index: 0, as: 'motion', character: 'si', music: false, takes: ticked }) as Promise<unknown>;
  const reply = await start([0, 1, 2]) as { actions: unknown[]; failed: { title: string; reason: string }[] };
  assert.deepEqual([reply.actions.length, reply.failed.map((x) => [x.title, x.reason])], [2, [['moves · Idle', 'too_long']]]);
  assert.deepEqual(f.ran('import').map((a) => a.slice(a.indexOf('--take=0') === -1 ? -3 : -2)), [
    ['--take=0', '--title=moves · Idle'], ['/moves.glb', '--take=1', '--title=moves · Wave'], ['--take=2', '--title=moves · Walk', '--same-change']]);
  assert.equal(f.restarts.length, 1);
  assert.equal((await start([0]) as Imported).reason, 'too_long');
  await assert.rejects(start([]), /bad_args/);
  assert.equal(f.restarts.length, 1);
});

over('a cancel during a file of several motions keeps those that are in, starts none after it and lets another import begin', async (f) => {
  const takes = ['Idle', 'Wave', 'Walk'].map((name, index) => ({ index, name, duration_s: 1 }));
  f.tool = (_script, args, _progress, signal) => (args[0] === 'inspect' ? done({ kind: 'motion', takes }) : args.includes('--take=0') ? done({ ok: true, action: { id: 'm' } })
    : new Promise((resolve) => { signal!.addEventListener('abort', () => resolve(refused('stopped'))); }));
  const { task } = await f.import({ step: 'inspect' }, ['/moves.glb']);
  const start = (ticked: number[]) => f.import({ step: 'start', task, index: 0, as: 'motion', character: 'si', music: false, takes: ticked }) as Promise<unknown>;
  const first = start([0, 1, 2]) as Promise<{ actions: unknown[]; failed: unknown[] }>;
  assert.ok(await until(2, () => f.ran('import').length === 2));
  assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: true });
  const { actions, failed } = await first;
  assert.deepEqual([actions.length, failed, f.ran('import').length, f.restarts.length], [1, [], 2, 1]);
  assert.equal((await f.import({ step: 'inspect' }, ['/moves.glb']) as { ok?: boolean }).ok, true);
});

over('a file dropped on her imports every motion in it as one change, and the notice counts them', async (f) => {
  const takes = ['Idle', 'Wave', 'Walk'].map((name, index) => ({ index, name, duration_s: 1 }));
  f.tool = (_script, args) => (args[0] === 'inspect' ? done({ kind: 'motion', takes }) : args.includes('--take=1') ? refused('{"reason": "too_long", "detail": ""}\n') : done({ ok: true, action: { id: 'm' } }));
  const said: string[] = [];
  const drops = new DropHandover({ desktop: () => ({ notice: (text: string) => said.push(text) }) as never, dance: () => false, importMotion: (files) => importMotion(f.ctx, async () => files) });
  drops.drop({ items: [{ kind: 'file', path: '/moves.vrma' }], truncated: false });
  assert.ok(await until(2, () => said.length === 1));
  assert.deepEqual(f.ran('import').map((a) => a.filter((x) => x.startsWith('--take') || x === '--same-change')), [['--take=0'], ['--take=1', '--same-change'], ['--take=2', '--same-change']]);
  assert.match(said[0]!, /2.*moves · Wave/);
  assert.equal(f.restarts.length, 1);
});

over('a drop of many files with large pictures sends the page at most 64 MB of them and still lists every file', async (f) => {
  f.tool = (_script, args) => {
    const thumbnail = join(arg(args, '--scratch'), 'thumbnail.png');
    writeFileSync(thumbnail, '');
    truncateSync(thumbnail, 40 * 1024 * 1024);
    return done(modelLine({ info: { name: 'Box', thumbnail } }));
  };
  const { files } = await f.import({ step: 'inspect' }, ['/a.vrm', '/b.vrm', '/c.vrm']) as unknown as { files: { model: { info: { thumbnail: string | null } } }[] };
  assert.deepEqual(files.map((x) => x.model.info.thumbnail !== null), [true, false, false]);
});

over('a rebuild of an id that is a path reads no model outside the library\'s characters', async (f) => {
  const outside = join(f.library, 'elsewhere', 'imports', 'model');
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(f.library, 'user'));
  writeFileSync(join(outside, 'imports.json'), JSON.stringify({ name: 'Box', member: 'Box.vrm', base: { id: 'si' } }));
  f.tool = () => done(modelLine());
  await assert.rejects(f.import({ step: 'inspect', rebuild: '../elsewhere' }), /bad_args/);
  assert.deepEqual(f.tools, []);
});

over('a second model import during one is refused, and the first can still be cancelled', async (f) => {
  f.tool = (_script, args, _progress, signal) => (args[0] !== 'build' ? done(modelLine())
    : new Promise((resolve) => { signal!.addEventListener('abort', () => resolve(refused('stopped'))); }));
  const { task } = await f.import({ step: 'inspect' }, ['/Box.vrm']);
  const start = () => f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si' });
  const first = start();
  assert.ok(await until(2, () => f.ran('build').length === 1));
  const second = await Promise.race([start(), sleep(500)]);
  assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: true });
  assert.equal(second?.reason, 'busy');
  assert.equal((await first).reason, 'cancelled');
});

over('an inspection whose page was left meanwhile keeps nothing for the next page', async (f) => {
  const { inspect } = packages(f), { tool } = f;
  f.tool = (...a) => {
    if (a[1][0] === 'check') f.page.end();
    return tool(...a);
  };
  assert.equal(await inspect(), undefined);
});

over('only a file picked as a video is sent to motion capture', async (f) => {
  const sent: unknown[] = [];
  f.ctx.agentd = { ndjson: async (_path: string, body: unknown) => { sent.push(body); return { status: 503, body: null }; } } as unknown as OpsContext['agentd'];
  for (const purpose of ['scope_file', 'mocap_video']) f.page.picked.set(purpose, { purpose, path: `/${purpose}` });
  assert.deepEqual(await f.call('mocap.captureVideo', { handle: 'scope_file' }), { ok: false, reason: 'invalid_handle' });
  assert.deepEqual(sent, []);
  await f.call('mocap.captureVideo', { handle: 'mocap_video' });
  assert.equal((sent[0] as { video_path: string }).video_path, '/mocap_video');
});

over('following a video ends the dance she dances, not another motion of hers; one that cannot start leaves it', async (f) => {
  const stopped: string[] = [];
  f.ctx.mocapLive = { start: async (_stream: string, source: string) => { if (source === 'gone') throw new Error('no such window'); }, stop: () => {}, setActive: () => {},
    sendLivePose: () => true } as unknown as OpsContext['mocapLive'];
  f.ctx.avatar = { livePlays: [{ playId: '1', id: 'mmd_waltz' }, { playId: '2', id: 'wave' }], stopAction: (id: string) => { stopped.push(id); } } as unknown as OpsContext['avatar'];
  await f.call('mocap.startLive', { streamId: 'a', sourceId: 'gone' });
  assert.deepEqual(stopped, []);
  await f.call('mocap.startLive', { streamId: 'b', sourceId: 'screen' });
  assert.deepEqual(stopped, ['1']);
});

over('a new live capture ends the one before, and one that cannot start gives the screen back', async (f) => {
  const open = new Set<string>();
  let active = false;
  f.ctx.mocapLive = { start: async (stream: string, source: string) => {
    if (source === 'gone') throw new Error('no such window');
    open.add(stream);
  }, stop: (stream: string) => { open.delete(stream); }, setActive: (on: boolean) => { active = on; }, sendLivePose: () => true } as unknown as OpsContext['mocapLive'];
  await f.call('mocap.startLive', { streamId: 'a', sourceId: 'screen' });
  await f.call('mocap.startLive', { streamId: 'b', sourceId: 'screen' });
  assert.deepEqual([[...open], active], [['b'], true]);
  assert.equal((await f.call('mocap.startLive', { streamId: 'c', sourceId: 'gone' }) as Imported).reason, 'capture_unavailable');
  assert.deepEqual([[...open], active], [[], false]);
});

// Last: the quit's abort is the process's.
over('quitting stops an import tool still running', async (f) => {
  f.tool = (_script, args, _progress, signal) => (args[0] === 'inspect' ? done({ kind: 'motion' }) : new Promise((resolve) => {
    signal!.addEventListener('abort', () => resolve(refused('stopped')));
    stopTools();
  }));
  const { task } = await f.import({ step: 'inspect' }, ['/a.bvh']);
  assert.equal((await f.import({ step: 'start', task, index: 0, as: 'motion', character: 'si', music: false })).ok, false);
});
