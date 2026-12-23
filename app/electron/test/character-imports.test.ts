import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { flushLogs } from '../src/main/log.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CATALOG_CHANGED } from '../../../protocol/ui-bridge/shell.mts';
import { handle } from '../src/common/bridge.ts';
import type { Actions, AvatarHello } from '../src/common/c3.ts';
import type { ImportProgress } from '../src/common/import-state.ts';
import { MmdSync } from '../src/common/mmd-sync.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import { type CharacterHold, CharacterSwitch, type SwitchOutcome, type SwitchPorts } from '../src/common/switch.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { characterOps, dropMmdScans, handDroppedDance, handDroppedImport, type ImportPicker, mmdOps, mmdScanRoot, stopTools } from '../src/main/ops/character.ts';
import type { OpsContext, ToolResult } from '../src/main/ops/context.ts';
import type { PreviewHost } from '../src/main/ops/preview.ts';
import { activeToolCount, runAgentdTool } from '../src/main/ops/tools.ts';
import { opsContext } from './ops-context.ts';
import { sleep, until } from './wait.ts';
import { writeCharacter, writeLibrary } from './character-package.ts';

class Link implements AvatarHost {
  hello: AvatarHello | null = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities: ['actions'] };
  companionCapabilities = ['actions'];
  hidden = false;
  currentCharacter: string | null = 'si';
  currentAppearance: string | null = 'mod_1';
  appearances = [{ id: 'default', name: '默认' }, { id: 'mod_1', name: '模组' }];
  layers = [];
  hiddenLayers = [];
  lastStats = null;
  lastPipeline = null;
  lastPlacement = null;
  setVisible() { return true; }
  stopSpeech() { return true; }
  async actions(): Promise<Actions> { return { v: 1, type: 'actions', character: 'si', switches: {}, actions: [] }; }
  async playAction() {}
  stopAction() {}
  async controlAction() {}
}

interface Fixture {
  dir: string; link: Link; calls: string[]; tools: string[][]; ctx: OpsContext;
  switcher: NonNullable<OpsContext['switcher']> & { busy: boolean; current: string | null };
  /** What the picker answers, in order; `files` and `folder` take the next one, `filesOrFolder` also one still pending. */
  picks: (string[] | string | null | Promise<string[]>)[];
  /** The options the picker was asked with. */
  asked: Record<string, unknown>[];
  /** Runs while a panel is open, before it answers. */
  whilePicking: () => void;
  tool: (script: string, args: string[], progress?: (p: ImportProgress) => void, signal?: AbortSignal) => ToolResult | Promise<ToolResult>;
  /** `character.onImport`'s events, in order. */
  pushed: unknown[];
  /** `mmd.onSync`'s. */
  synced: unknown[];
  /** Calls of `library.rosterChanged`. */
  rosters: number;
  /** The page document the calls come from. */
  page: PageSession;
  call(op: string, ...args: unknown[]): Promise<unknown>;
  /** `character.import`, with the paths the preload adds for a drop on the page. */
  import(request: unknown, paths?: string[]): Promise<Record<string, unknown>>;
  done(): Promise<void>;
}

function fixture(o: { catalog?: boolean; link?: boolean; mmdSync?: OpsContext['mmdSync']; preview?: OpsContext['preview'];
  agentd?: OpsContext['agentd']; confirm?: OpsContext['confirm']; recoverRole?: NonNullable<OpsContext['library']>['recoverRole'];
  /** Fills the support dir before the ops start. */
  left?: (dir: string) => void } = {}):
  Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'imports-'));
  writeFileSync(join(dir, 'config.json'), '{}');
  o.left?.(dir);
  const link = new Link(), calls: string[] = [], tools: string[][] = [];
  const switcher: Fixture['switcher'] = {
    busy: false, held: false, current: 'si',
    switchOutcome: async (): Promise<SwitchOutcome> => { throw new Error('unused'); },
    hold(): CharacterHold | null {
      if (this.busy || this.held) return null;
      this.held = true;
      return { switchOutcome: (id) => this.switchOutcome(id), release: () => { this.held = false; } };
    },
  };
  const f = { dir, link, calls, tools, switcher, picks: [], asked: [], whilePicking: () => {}, pushed: [], synced: [], rosters: 0,
    tool: () => ({ last: '', status: 1, stderr: 'no tool' }) } as unknown as Fixture;
  const picker: ImportPicker = {
    files: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
      f.whilePicking();
      const next = f.picks.shift();
      return Array.isArray(next) ? next : [];
    },
    folder: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
      const next = f.picks.shift();
      return typeof next === 'string' ? next : null;
    },
    filesOrFolder: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
      f.whilePicking();
      const next = f.picks.shift();
      return Array.isArray(next) || next instanceof Promise ? next : [];
    },
    saveAs: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
      const next = f.picks.shift();
      return typeof next === 'string' ? next : null;
    },
  };
  const ctx = opsContext(dir, { agentd: o.agentd ?? null,
    avatar: o.link === false ? null : link, switcher: o.link === false ? null : switcher, mmdSync: o.mmdSync, preview: o.preview,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => { calls.push(`restart held=${switcher.held}`); }, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => {
        calls.push(`restartAvatar held=${switcher.held}`);
        const hello = link.hello;
        link.hello = null;
        setTimeout(() => { link.hello = hello; }, 50);
      } },
    library: { catalog: o.catalog === false ? null : join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si',
      hookCommand: '', rosterChanged: () => { f.rosters += 1; },
      recoverRole: o.recoverRole,
      runTool: async (script, args, progress, signal) => {
        tools.push([script, ...args]);
        calls.push(`tool held=${switcher.held}`);
        return f.tool(script, args, progress, signal);
      } },
    confirm: o.confirm ?? (async () => true), log: (line) => calls.push(`log ${line}`) });
  f.ctx = ctx;
  const ops = new Map(Object.entries({ ...characterOps(ctx, picker), ...mmdOps(ctx, picker, join(dir, 'scans')) }));
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'character.onImport' && kind === 'event') f.pushed.push(JSON.parse(payload!.data));
    if (stream === 'mmd.onSync' && kind === 'event') f.synced.push(JSON.parse(payload!.data));
  });
  f.page = page;
  f.call = async (op, ...args) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
  f.import = async (request, paths) => await ops.get('character.import')!([request, paths ?? null], page) as Record<string, unknown>;
  f.done = async () => {
    // A log write still in flight creates its file under logs/ while rmSync runs (ENOTEMPTY).
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  };
  return f;
}

const LIBRARY = (f: Fixture) => join(f.dir, 'library');
const MOTION_LINE = JSON.stringify({ ok: true, action: { id: 'mmd_dance_1', title: 'dance', duration_s: 12.5, has_bgm: true },
  format: 'vmd', warnings: ['ik_dropped'] });
const ACTION = { id: 'mmd_dance_1', title: 'dance', durationS: 12.5, hasBgm: true, format: 'vmd', warnings: ['ik_dropped'] };
const err = (code: string, detail: string) => ({ error: { code, detail } });

test('character.importMotion asks for one motion file and a BGM while holding the switch, runs motion_tool import, restarts the renderer', async () => {
  const f = fixture();
  try {
    const dance = join(f.dir, 'dance.bvh'), song = join(f.dir, 'song.mp3');
    f.picks = [[dance], [song]];
    f.tool = () => ({ last: MOTION_LINE, status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    assert.deepEqual(f.tools, [['motion_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', dance,
      '--bgm', song]]);
    assert.deepEqual(f.calls, ['pick held=true', 'pick held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.equal(f.switcher.held, false);
    assert.deepEqual(f.asked.map((a) => [a.title, a.extensions, a.multiple]), [
      ['导入动作', ['bvh', 'glb', 'gltf', 'vrma', 'fbx'], false],
      ['选择背景音乐', ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'], false]]);
  } finally {
    await f.done();
  }
});

test('character.importMotion passes on motion_tool\'s failure line and does not restart the renderer', async () => {
  const f = fixture();
  try {
    f.picks = [[join(f.dir, 'a.bvh'), join(f.dir, 'b.bvh')]];
    f.tool = () => ({ last: '', status: 1, stderr: 'log\n{"reason": "bad_vmd", "detail": "header"}\n' });
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'bad_vmd', detail: 'header' });
    f.picks = [[join(f.dir, 'a.bvh'), join(f.dir, 'b.bvh')]];
    f.tool = () => ({ last: '{"ok": tr', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importMotion'),
      { ok: false, reason: 'internal', detail: 'motion_tool printed no result: {"ok": tr' });
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), []);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.addHerMotion posts her motion to agentd while holding the switch, restarts the renderer, passes on a refusal', async () => {
  const posts: string[] = [];
  let reply = { status: 200, body: JSON.parse(MOTION_LINE.replace('"vmd"', '"generated"')) as Record<string, unknown> };
  const f = fixture({ agentd: { json: async (method: string, path: string) => {
    posts.push(`${method} ${path} held=${f.switcher.held}`);
    return reply;
  } } as unknown as OpsContext['agentd'] });
  try {
    assert.deepEqual(await f.call('character.addHerMotion', 'si', 'gm-0123456789abcdef', 'a bow'), { ok: true, action: { ...ACTION, format: 'generated' } });
    assert.deepEqual(posts, ['POST /motions/library/gm-0123456789abcdef/table held=true']);
    assert.deepEqual(f.calls, ['restartAvatar held=true']);
    assert.equal(f.switcher.held, false);
    reply = { status: 409, body: { error: 'already_imported', detail: 'si already has an import of gm-0123456789abcdef.efgen' } };
    assert.deepEqual(await f.call('character.addHerMotion', 'si', 'gm-0123456789abcdef', 'a bow'),
      { ok: false, reason: 'already_imported', detail: 'si already has an import of gm-0123456789abcdef.efgen' });
    assert.deepEqual(f.calls, ['restartAvatar held=true']);
    assert.deepEqual(await f.call('character.addHerMotion', 'other', 'gm-0123456789abcdef', 'a bow'),
      { ok: false, reason: 'character_changed', detail: '当前角色已切换，本次修改未生效' });
    assert.equal(posts.length, 2);
  } finally {
    await f.done();
  }
});

const SCANS = (f: Fixture) => join(f.dir, 'scans');
const arg = (args: string[], name: string) => args[args.indexOf(name) + 1]!;

/** motion_tool mmd-scan as W-A prints it: two bodies, a face, a camera and the music in the folder it unpacks to. */
function scanLine(root: string) {
  const at = (name: string) => join(root, name);
  return JSON.stringify({
    ok: true, title: 'サンプルダンス', root,
    bodies: [
      { path: at('a[f-19].vmd'), name: 'a[f-19].vmd', label: 'SampleDancerA', model: 'サンプルモデルA', duration_s: 223.33, place_frame: -19, has_morph: true },
      { path: at('b[f-19].vmd'), name: 'b[f-19].vmd', label: 'SampleDancerB', model: 'サンプルモデルB', duration_s: 220, place_frame: -19, has_morph: false },
    ],
    faces: [{ path: at('lip.vmd'), name: 'lip.vmd', duration_s: 210, morphs: 5 }],
    cameras: [{ path: at('cam.vmd'), name: 'cam.vmd', duration_s: 223, place_frame: null }],
    audio: [{ path: at('inst.wav'), name: 'inst.wav' }],
    ignored: [{ name: 'Readme.txt', reason: 'not_motion' }],
    suggested: { body: 0, face: 0, camera: 0, audio: 0, bgm_start_s: -0.633 },
  });
}

/** The fake motion_tool: mmd-scan makes its unpack folder and prints `scanLine`; import prints an action named by its title. */
function scanTool(f: Fixture, fail: (args: string[]) => string | null = () => null) {
  f.tool = (_script, args) => {
    if (args[0] === 'mmd-scan') {
      mkdirSync(arg(args, '--unpack-to'));
      return { last: scanLine(arg(args, '--unpack-to')), status: 0, stderr: '' };
    }
    const failure = fail(args);
    if (failure !== null) return { last: '', status: 1, stderr: failure };
    const title = args.find((a) => a.startsWith('--title='))!.slice(8);
    return { last: JSON.stringify({ ok: true, action: { id: `mmd_${title.length}`, title, duration_s: 220, has_bgm: true } }), status: 0, stderr: '' };
  };
}

const imported = (title: string) => ({ id: `mmd_${title.length}`, title, durationS: 220, hasBgm: true, format: 'vmd', warnings: [] });

test('each support dir has its own private scan root under supportDir/tmp; dropMmdScans deletes every scan under one', async () => {
  const f = fixture();
  try {
    assert.equal(mmdScanRoot(f.dir), join(f.dir, 'tmp', 'mmd-scan'));
    assert.equal(mmdScanRoot(f.dir), mmdScanRoot(f.dir));
    assert.notEqual(mmdScanRoot(join(f.dir, 'a')), mmdScanRoot(join(f.dir, 'b')));
    scanTool(f);
    f.picks = [[join(f.dir, 'a.zip')]];
    await f.call('mmd.scan', { folder: false });
    assert.equal(existsSync(arg(f.tools[0]!, '--unpack-to')), true);
    dropMmdScans(SCANS(f));
    assert.equal(existsSync(SCANS(f)), false);
    dropMmdScans(SCANS(f));
  } finally {
    await f.done();
  }
});

test('mmd.* with 舞蹈 turned off while a panel is open: says so and runs no motion_tool; the pending scan is dropped', async () => {
  const f = fixture();
  try {
    scanTool(f);
    const config = join(f.dir, 'config.json'), off = { ok: false, reason: 'plugin_off', detail: '舞蹈已关闭：请在「功能」开启「舞蹈」' };
    f.picks = [[join(f.dir, 'a.zip')]];
    const { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    const unpack = arg(f.tools[0]!, '--unpack-to');
    f.whilePicking = () => writeFileSync(config, JSON.stringify({ plugins: { dance: false } }));
    f.picks = [[join(f.dir, 'song.mp3')]];
    assert.deepEqual(await f.call('mmd.pickScanAudio', token), off);
    assert.equal(existsSync(unpack), false);
    writeFileSync(config, '{}');
    f.picks = [[join(f.dir, 'b.zip')]];
    assert.deepEqual(await f.call('mmd.scan', { folder: false }), off);
    writeFileSync(config, '{}');
    f.picks = [[join(f.dir, 'song.mp3')]];
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_a', { bgm: 'pick', bgmStartS: null }), off);
    assert.equal(f.tools.length, 1);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('mmd.importScan with 舞蹈 turned off after the first body imports no more and reports the one done', async () => {
  const f = fixture();
  try {
    const config = join(f.dir, 'config.json');
    scanTool(f, () => {
      writeFileSync(config, JSON.stringify({ plugins: { dance: false } }));
      return null;
    });
    f.picks = [[join(f.dir, 'pack.zip')]];
    const { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }), { ok: false, reason: 'plugin_off',
      detail: '舞蹈已关闭：请在「功能」开启「舞蹈」', actions: [imported('サンプル · SampleDancerA')] });
    assert.equal(f.tools.length, 2);
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), ['restartAvatar held=true']);
    assert.deepEqual(readdirSync(SCANS(f)), []);
  } finally {
    await f.done();
  }
});

test('an older mmd.scan that finishes after a newer one is cancelled and leaves the newer scan the page shows', async () => {
  const f = fixture();
  try {
    let started!: () => void, finishFirst!: () => void;
    const firstStarted = new Promise<void>((r) => { started = r; }), firstMayFinish = new Promise<void>((r) => { finishFirst = r; });
    f.tool = async (_script, args) => {
      mkdirSync(arg(args, '--unpack-to'));
      if (f.tools.length === 1) {
        started();
        await firstMayFinish;
      }
      return { last: scanLine(arg(args, '--unpack-to')), status: 0, stderr: '' };
    };
    f.picks = [[join(f.dir, 'a.zip')], [join(f.dir, 'b.zip')]];
    const first = f.call('mmd.scan', { folder: false });
    await firstStarted;
    const second = await f.call('mmd.scan', { folder: false }) as { ok: true; token: string };
    const [one, two] = [arg(f.tools[0]!, '--unpack-to'), arg(f.tools[1]!, '--unpack-to')];
    finishFirst();
    assert.deepEqual(await first, { ok: false, reason: 'cancelled' });
    assert.deepEqual([existsSync(one), existsSync(two)], [false, true]);
    scanTool(f);
    assert.equal((await f.call('mmd.importScan', { ...PLAN, items: [PLAN.items[0]], token: second.token }) as { ok: boolean }).ok, true);
  } finally {
    await f.done();
  }
});

test('mmd.scan of a drop scans the files dropped on her without a panel, once; another or a used token runs nothing', async () => {
  const f = fixture();
  try {
    scanTool(f);
    const body = join(f.dir, 'a.vmd'), face = join(f.dir, 'lip.vmd'), song = join(f.dir, 'song.mp3');
    const first = handDroppedDance(f.ctx, [join(f.dir, 'old.vmd')]);
    const token = handDroppedDance(f.ctx, [body, face, song]);
    assert.deepEqual(await f.call('mmd.scan', { drop: first }), { ok: false, reason: 'cancelled' }, 'a later drop replaces it');
    const reply = await f.call('mmd.scan', { drop: token }) as { ok: true; token: string };
    assert.equal(reply.ok, true);
    assert.deepEqual(f.tools[0]!.slice(0, 8), ['motion_tool.py', 'mmd-scan', '--source', body, '--extra', face, '--extra', song]);
    assert.deepEqual(f.asked, [], 'no panel opens');
    assert.deepEqual(await f.call('mmd.scan', { drop: token }), { ok: false, reason: 'cancelled' });
    assert.deepEqual(await f.call('mmd.scan', { drop: '/etc/passwd' }), { ok: false, reason: 'cancelled' });
    assert.equal(f.tools.length, 1);
    assert.equal(existsSync(arg(f.tools[0]!, '--unpack-to')), true, 'the page opened again keeps the scan it shows');
    for (const bad of [{ drop: 1 }, { folder: false, drop: token }]) assert.deepEqual(await f.call('mmd.scan', bad), err('bad_args', 'mmd.scan'));
  } finally {
    await f.done();
  }
});

const PLAN = { items: [{ body: 0, title: 'サンプル · SampleDancerA' }, { body: 1, title: 'サンプル · SampleDancerB' }], face: 0, camera: 0, audio: 0,
  bgmStartS: -0.633, project: 'サンプルダンス' };

test('mmd.importScan imports each body in turn with the chosen face, camera, music and offset, restarts her once, then drops the scan', async () => {
  const f = fixture();
  try {
    scanTool(f);
    await f.call('character.onImport', 1);
    f.picks = [[join(f.dir, 'pack.zip')]];
    const { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    const unpack = arg(f.tools[0]!, '--unpack-to');
    f.calls.length = 0;
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }),
      { ok: true, actions: [imported('サンプル · SampleDancerA'), imported('サンプル · SampleDancerB')] });
    const tail = ['--morph', join(unpack, 'lip.vmd'), '--camera', join(unpack, 'cam.vmd'), '--bgm', join(unpack, 'inst.wav'), '--bgm-start=-0.633'];
    assert.deepEqual(f.tools.slice(1), [
      ['motion_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', join(unpack, 'a[f-19].vmd'), ...tail,
        '--title=サンプル · SampleDancerA', '--project=サンプルダンス', '--role=SampleDancerA'],
      ['motion_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', join(unpack, 'b[f-19].vmd'), ...tail,
        '--title=サンプル · SampleDancerB', '--project=サンプルダンス', '--role=SampleDancerB']]);
    assert.deepEqual(f.calls, ['tool held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.equal(f.switcher.held, false);
    assert.deepEqual(f.pushed.map((p) => [(p as { kind: string }).kind, (p as { title: string }).title, (p as { stage: string }).stage]), [
      ['mmd', 'サンプル · SampleDancerA', null], ['mmd', 'サンプル · SampleDancerA', 'reload'], [null, null, null],
      ['mmd', 'サンプル · SampleDancerB', null], ['mmd', 'サンプル · SampleDancerB', 'reload'], [null, null, null]]);
    assert.equal(existsSync(unpack), false);
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }), { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入',
      actions: [] });
  } finally {
    await f.done();
  }
});

test('mmd.importScan stops at the first failure and reports it with the ones already done; she restarts only when one was', async () => {
  const f = fixture();
  try {
    let failing = '--role=SampleDancerA';
    scanTool(f, (args) => (args.includes(failing) ? '{"reason": "too_long", "detail": "361 s"}\n' : null));
    f.picks = [[join(f.dir, 'pack.zip')]];
    let { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }), { ok: false, reason: 'too_long', detail: '361 s', actions: [] });
    assert.equal(f.tools.length, 2, 'the second body is not tried');
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), []);
    assert.deepEqual(readdirSync(SCANS(f)), []);
    failing = '--role=SampleDancerB';
    f.picks = [[join(f.dir, 'pack.zip')]];
    ({ token } = await f.call('mmd.scan', { folder: false }) as { token: string });
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }),
      { ok: false, reason: 'too_long', detail: '361 s', actions: [imported('サンプル · SampleDancerA')] });
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), ['restartAvatar held=true']);
    assert.deepEqual(readdirSync(SCANS(f)), []);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.importOutfit asks for the mod folder while holding the switch, runs outfit_tool import, restarts the renderer', async () => {
  const f = fixture();
  try {
    const mod = join(f.dir, 'Red Coat');
    f.picks = [mod];
    f.tool = () => ({ last: JSON.stringify({ ok: true, appearance: { id: 'mod_1a2b', name: 'Red Coat' }, warnings: ['texture_unbound:a.dds'] }),
      status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importOutfit'),
      { ok: true, appearance: { id: 'mod_1a2b', name: 'Red Coat' }, warnings: ['texture_unbound:a.dds'] });
    assert.deepEqual(f.tools, [['outfit_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', mod]]);
    assert.deepEqual(f.calls, ['pick held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.equal(f.asked[0]!.title, '导入外观模组');
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.removeOutfit runs outfit_tool remove, moves a remembered look on it to her first appearance, restarts', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ last_appearance: { si: 'mod_1', cedar: 'mod_1' } }));
    f.tool = () => ({ last: '{"ok": true}', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_1'), { ok: true, appearance: { id: 'mod_1' } });
    assert.deepEqual(f.tools, [['outfit_tool.py', 'remove', '--library', LIBRARY(f), '--character', 'si', '--appearance', 'mod_1']]);
    assert.deepEqual(f.calls, ['tool held=true', 'restartAvatar held=true']);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')).last_appearance, { si: 'default', cedar: 'mod_1' });
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_2'), { ok: true, appearance: { id: 'mod_2' } });
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')).last_appearance, { si: 'default', cedar: 'mod_1' });
  } finally {
    await f.done();
  }
});

const IDLE = { running: false, kind: null, title: null, stage: null, fraction: 0 };
const state = (kind: string, title: string, stage: string | null, fraction: number) => ({ running: true, kind, title, stage, fraction });

/** A picked folder `batch` and two picked files, and character_tool's check of them: the folder's `a.acchar`,
 *  package folder `b` and `d.acchar`, then `x.acchar` and `notes.txt`. `check()` answers the check
 *  of the picked paths. */
function batch(f: Fixture) {
  const dir = join(f.dir, 'batch');
  const x = join(f.dir, 'x.acchar'), notes = join(f.dir, 'notes.txt');
  const sources = [join(dir, 'a.acchar'), join(dir, 'b'), join(dir, 'd.acchar'), x, notes];
  const row = (id: string, name: string, incoming: string, installed: string | null, relation: string, outfits = 0) =>
    ({ id, name, incoming_version: incoming, installed_version: installed, relation, installed_imports: { outfits, motions: 0 }, chains_lost: outfits > 0, own_model: false });
  const rows = [row('aster', '阿斯特', '1.0.0', null, 'new'), row('si', '斯', '1.2.116', '1.2.105', 'newer', 2),
    row('cedar', '陈', '1.0.0', '1.0.0', 'same'), row('birch', '桦', '0.9.0', '1.0.0', 'older'), { error: 'unsupported_package_file' }];
  const listed: Record<string, unknown>[] = rows.map((r, i) => ({ source: sources[i], ...r }));
  const check = (): ToolResult => ({ status: 0, stderr: '', last: JSON.stringify(listed) });
  return { dir, x, notes, sources, listed, check };
}

test('character.importPackage install: the chosen candidates in turn as 第 i/N 个, replacing where asked, one roster refresh and one restart', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check() : args[1] === b.sources[0]
      ? { last: '', status: 2, stderr: 'pack_rejected: host: FAIL exit 78\n' } : { last: '{}', status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    // The package panel opens in 下载, on both systems, not where another panel was last.
    assert.deepEqual(f.asked.map((a) => [a.extensions, a.fromDownloads]), [[['acchar'], true]]);
    await f.call('character.onImport', 1);
    f.tools.length = 0;
    f.calls.length = 0;
    const items = [{ index: 0, replace: false }, { index: 1, replace: true }, { index: 2, replace: true }, { index: 3, replace: false }, { index: 4, replace: false }];
    assert.deepEqual(await f.call('character.importPackage', { step: 'install', token, items }), { ok: true, results: [
      { index: 0, source: b.sources[0], name: '阿斯特', id: 'aster', outcome: 'failed', reason: 'pack_rejected', detail: 'host: FAIL exit 78' },
      { index: 1, source: b.sources[1], name: '斯', id: 'si', outcome: 'installed' },
      { index: 2, source: b.sources[2], name: '陈', id: 'cedar', outcome: 'skipped', reason: 'same' },
      { index: 3, source: b.x, name: '桦', id: 'birch', outcome: 'skipped', reason: 'not_replaced' },
      { index: 4, source: b.notes, name: 'notes.txt', id: null, outcome: 'failed', reason: 'unsupported_package_file' },
    ] });
    assert.deepEqual(f.tools, [
      ['character_tool.py', 'check', b.sources[1], '--library', LIBRARY(f)],
      ['character_tool.py', 'install', b.sources[0], '--library', LIBRARY(f), '--expect', 'aster'],
      ['character_tool.py', 'install', b.sources[1], '--library', LIBRARY(f), '--expect', 'si', '--replace']],
      'the package replaced is checked again; each install names the character the check read, so a file changed since names no other');
    assert.equal(f.rosters, 1);
    assert.deepEqual(f.calls, ['tool held=true', 'tool held=true', `log character import ${b.sources[0]} failed: pack_rejected: host: FAIL exit 78`,
      'tool held=true', 'restartAvatar held=true'],
      'she shows the replaced package: one restart');
    assert.equal(f.switcher.held, false);
    assert.deepEqual(f.pushed, [state('package', '第 1/2 个：阿斯特', null, 0), IDLE, state('package', '第 2/2 个：斯', null, 0),
      state('package', '第 2/2 个：斯', 'reload', 1), IDLE]);
    assert.deepEqual(await f.call('character.importPackage', { step: 'install', token, items }), { ok: false, reason: '识别结果已失效，请重新导入' });
    assert.deepEqual(await f.call('character.importPackage', { step: 'install', token, items: [{ index: 0 }] }), err('bad_args', 'character.importPackage'));
  } finally {
    await f.done();
  }
});

test('character.importPackage install: an installed package names the imports of the replaced one it could not take and counts its chain edits', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check()
      : { last: JSON.stringify({ revision: 1, ids: ['si'], not_carried_over: ['雨衣', '跳舞'], chain_edits_not_carried_over: 2 }), status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const reply = await f.call('character.importPackage', { step: 'install', token, items: [{ index: 1, replace: true }] }) as
      { results: { id: string | null; outcome: string; notCarriedOver?: string[]; chainEditsNotCarriedOver?: number }[] };
    assert.deepEqual(reply.results.find((r) => r.id === 'si'),
      { index: 1, source: b.sources[1], name: '斯', id: 'si', outcome: 'installed', notCarriedOver: ['雨衣', '跳舞'], chainEditsNotCarriedOver: 2 });
  } finally {
    await f.done();
  }
});

test('character.importPackage install: a failed last package still refreshes the roster and the preview once; nothing installed refreshes nothing', async () => {
  let previews = 0;
  const f = fixture({ preview: { packagesChanged: () => { previews += 1; } } as unknown as PreviewHost });
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check() : args[1] === b.x
      ? { last: '', status: 2, stderr: 'same_version_different_content' } : { last: '{}', status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    let { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const reply = await f.call('character.importPackage', { step: 'install', token, items: [{ index: 0, replace: false }, { index: 3, replace: true }] }) as
      { results: { outcome: string }[] };
    assert.deepEqual(reply.results.map((r) => r.outcome), ['installed', 'skipped', 'skipped', 'failed', 'failed']);
    assert.equal(f.rosters, 1);
    assert.equal(previews, 1, 'the preview reads the new package of a character it is not showing');
    assert.ok(!f.calls.some((c) => c.startsWith('restartAvatar')), 'no replaced package is shown');
    f.picks = [[b.dir, b.x, b.notes]];
    ({ token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string });
    await f.call('character.importPackage', { step: 'install', token, items: [] });
    assert.equal(f.rosters, 1);
  } finally {
    await f.done();
  }
});

test('character.importPackage install replaces only the installed package the check showed: one changed since is refused for a new check, an unchanged one installs', async () => {
  // The last two: the picked file swapped for another version or package of the same character since.
  for (const since of [{ own_model: true }, { installed_version: '1.2.110' }, null, { incoming_version: '1.2.117' }, { name: '斯·新' }]) {
    const f = fixture();
    try {
      const b = batch(f);
      let rows = b.listed;
      f.tool = (_script, args) => (args[0] === 'check' ? { status: 0, stderr: '', last: JSON.stringify(rows) } : { last: '{}', status: 0, stderr: '' });
      f.picks = [[b.dir, b.x, b.notes]];
      const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
      // Another window replaced the installed `si` after this check showed what its replacement costs.
      if (since !== null) rows = rows.map((r) => (r.id === 'si' ? { ...r, ...since } : r));
      const reply = await f.call('character.importPackage', { step: 'install', token, items: [{ index: 1, replace: true }] }) as
        { ok: boolean; reason?: string; results?: { id: string | null; outcome: string }[] };
      const installs = f.tools.filter((t) => t[1] === 'install');
      if (since !== null) {
        assert.deepEqual(reply, { ok: false, reason: '识别结果已失效，请重新导入' }, JSON.stringify(since));
        assert.deepEqual(installs, []);
      } else {
        assert.equal(reply.results!.find((r) => r.id === 'si')!.outcome, 'installed');
        assert.equal(installs.length, 1);
      }
      assert.equal(f.switcher.held, false);
    } finally {
      await f.done();
    }
  }
});

/** A sync of `si` that runs until `end`; the shell's object as index.ts hands it to the ops. */
function baking() {
  let end: () => void = () => {};
  const events = new PushSource('sync');
  const sync = new MmdSync({
    run: () => new Promise((resolve) => { end = () => resolve({ character: 'si', version: '1.0.0', baked: [], renamed: [], music: [], removed: [], failed: [] }); }),
    reload: async () => {}, current: () => 'si', send: (s) => events.send(s), log: () => {},
  });
  return { mmd: { sync, events }, start: () => sync.follow('si'), end: () => end() };
}

test('while the shared MMD library bakes, the motion imports, mmd.importScan, setMedia, renameMotion and removeMotion are busy and run nothing', async () => {
  const b = baking();
  const f = fixture({ mmdSync: b.mmd });
  try {
    assert.deepEqual(await f.call('mmd.syncState'), { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 });
    assert.equal(await f.call('mmd.onSync', 1), null);
    const done = b.start();
    await new Promise((r) => setImmediate(r));
    const running = { running: true, character: 'si', total: 0, done: 0, failed: 0, stage: null, fraction: 0 };
    assert.deepEqual(await f.call('mmd.syncState'), running);
    assert.deepEqual(f.synced, [running]);
    const SYNCING = { ok: false, reason: 'busy', detail: '正在为角色转换共享库中的 MMD 动作' };
    f.picks = [[join(f.dir, 'dance.bvh')]];
    assert.deepEqual(await f.call('character.importMotion'), SYNCING);
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token: 'x' }), { ...SYNCING, actions: [] });
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'pick', bgmStartS: null }), SYNCING);
    assert.deepEqual(await f.call('character.renameMotion', 'si', 'm', '慢舞'), SYNCING);
    assert.deepEqual(await f.call('character.removeMotion', 'si', 'm'), SYNCING);
    assert.deepEqual(f.tools, []);
    assert.deepEqual(f.asked, [], 'no panel opens');
    assert.equal(f.switcher.held, false);
    b.end();
    await done;
    assert.deepEqual(f.synced.at(-1), { ...running, running: false, character: null });
    f.tool = () => ({ last: JSON.stringify({ id: 'm', title: '慢舞' }), status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.renameMotion', 'si', 'm', '慢舞'), { ok: true, id: 'm', title: '慢舞' });
  } finally {
    await f.done();
  }
});

/** A library of `ids` at `library/current.json`, `def` its default. */
function catalog(f: Fixture, ids: string[], def: string) {
  writeLibrary(LIBRARY(f), ids.map((id) => ({ id, entries: { 'character.json': definition(id, '1.0.0') } })), { default_character: def });
}

const definition = (id: string, version: string) => ({ id, version, display: { name: { 'zh-Hans': id } } });

const removed = (ids: string[]): ToolResult => ({ last: JSON.stringify({ revision: 1, ids }), status: 0, stderr: '' });

const DAMAGED_PACKAGE = 'packages/si/1.0.0.acchar';
const foundDamage = (present: boolean): ToolResult => ({
  last: JSON.stringify(present ? [{ id: 'si', package: DAMAGED_PACKAGE }] : []), status: 0, stderr: '',
});

test('character.removePackage of the current character switches to the default first; a failed switch removes nothing', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'birch', 'si'], 'birch');
    const asked: string[] = [];
    const sw = f.switcher;
    sw.switchOutcome = async (id) => (asked.push(id), { kind: 'failed', stage: 'avatar', reason: 'load_failed', detail: 'boom' });
    assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: false, reason: 'load_failed', detail: 'boom' });
    assert.deepEqual(f.tools, []);
    sw.switchOutcome = async (id) => (asked.push(id), sw.current = id, { kind: 'switched' });
    f.tool = () => removed(['aster', 'birch']);
    assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
    assert.deepEqual(asked, ['birch', 'birch']);
    assert.deepEqual(f.tools, [['character_tool.py', 'remove', 'si', '--library', LIBRARY(f)]]);
    assert.ok(!f.calls.some((c) => c.startsWith('restart')), JSON.stringify(f.calls));
    // The default is the one removed: the first other character.
    catalog(f, ['aster', 'birch'], 'birch');
    sw.current = 'birch';
    f.tool = () => removed(['aster']);
    assert.deepEqual(await f.call('character.removePackage', 'birch'), { ok: true });
    assert.equal(asked.at(-1), 'aster');
  } finally {
    await f.done();
  }
});

test('character.removePackage of the current character removes nothing while no renderer is linked, and removes once the switch lands', async () => {
  // The last round: agentd, starting, does not say who she is either.
  for (const [linked, status] of [[false, 200], [true, 200], [false, 503]] as const) {
    const f = fixture({ agentd: { json: async () => ({ status, body: status === 200 ? { character: 'si' } : null }) } as unknown as OpsContext['agentd'] });
    try {
      catalog(f, ['birch', 'si'], 'birch');
      const restarted: string[] = [];
      const sw: CharacterSwitch = new CharacterSwitch({
        agentdRunning: () => true, prepare: async (id) => ({ kind: 'prepared', switchId: id }), commit: async () => ({ kind: 'committed' }),
        abort: async () => ({ kind: 'aborted' }), setAgentdCharacter: async () => ({ kind: 'changed', changed: true }), readAgentd: async () => null,
        setCharacter: (id) => linked && (setTimeout(() => sw.avatar({ kind: 'changed', id })), true),
        restartAvatar: (id) => { restarted.push(id); }, persist: () => {}, renderable: () => true, known: () => true, log: () => {}, record: () => {},
      } satisfies SwitchPorts);
      if (status === 200) sw.agentdReported('si');
      if (linked) sw.avatar({ kind: 'current', id: 'si' });
      f.ctx.switcher = sw;
      f.tool = () => removed(['birch']);
      const reply = await f.call('character.removePackage', 'si');
      if (linked) {
        assert.deepEqual(reply, { ok: true });
        assert.equal(sw.current, 'birch');
        assert.deepEqual(f.tools, [['character_tool.py', 'remove', 'si', '--library', LIBRARY(f)]]);
      } else {
        assert.deepEqual(reply, { ok: false, reason: '角色画面尚未连接' });
        assert.deepEqual(f.tools, []);
        assert.deepEqual(restarted, []);
      }
      assert.equal(sw.held, false);
    } finally {
      await f.done();
    }
  }
});

test('character.removePackage owns the switch before reading /state and through publication', async () => {
  const reading = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let reads = 0;
  const f = fixture({ agentd: { json: async () => {
    reads++;
    reading.resolve();
    await reply.promise;
    return { status: 200, body: { character: null } };
  } } as unknown as OpsContext['agentd'] });
  try {
    catalog(f, ['aster', 'si'], 'si');
    f.switcher.switchOutcome = async () => f.switcher.held
      ? { kind: 'failed', stage: 'prepare', reason: '正在导入动作，请在导入完成后再切换角色' }
      : { kind: 'switched' };
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check() : removed(args[1] === 'si' ? ['aster'] : []));
    f.picks = [[b.dir]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    f.tools.length = 0;
    const first = f.call('character.removePackage', 'si');
    await reading.promise;
    const second = f.call('character.removePackage', 'aster');
    const third = f.call('character.switchTo', 'aster');
    const fourth = f.call('character.importPackage', { step: 'install', token, items: [{ index: 0, replace: false }] });
    await new Promise((resolve) => setImmediate(resolve));
    const heldWhileReading = f.switcher.held;
    reply.resolve();
    const [removedFirst, competingRemove, competingSwitch, competingImport] = await Promise.all([first, second, third, fourth]);
    assert.equal(heldWhileReading, true);
    assert.equal(reads, 1);
    assert.deepEqual(removedFirst, { ok: true });
    assert.deepEqual(competingRemove, { ok: false, reason: '正在切换角色，或另一项导入尚未完成' });
    assert.deepEqual(competingSwitch, { ok: false, stage: 'prepare', reason: '正在导入动作，请在导入完成后再切换角色' });
    assert.deepEqual(competingImport, competingRemove);
    assert.deepEqual(f.tools.map((call) => call[2]), ['si']);
    assert.equal(f.switcher.held, false);
  } finally {
    reply.resolve();
    await f.done();
  }
});

test('character.removePackage uses the committed roster in both directions when another writer changes it', async () => {
  for (const { before, id, committed } of [
    { before: ['aster', 'si'], id: 'aster', committed: [] },
    { before: ['si'], id: 'si', committed: ['aster'] },
  ]) {
    const f = fixture();
    try {
      f.switcher.current = null;
      catalog(f, before, 'si');
      f.tool = () => removed(committed);
      assert.deepEqual(await f.call('character.removePackage', id), { ok: true });
      assert.equal(f.calls.filter((call) => call.startsWith('restart')).length, committed.length === 0 ? 2 : 0);
      assert.equal(f.switcher.held, false);
    } finally {
      await f.done();
    }
  }
});

test('character.removePackage reconciles when the role switched to is missing from the committed roster', async () => {
  const f = fixture();
  try {
    catalog(f, ['birch', 'si'], 'birch');
    f.switcher.switchOutcome = async (target) => {
      assert.equal(target, 'birch');
      f.switcher.current = target;
      return { kind: 'switched' };
    };
    f.switcher.emptied = () => { f.switcher.current = null; };
    f.tool = () => removed(['cedar']);
    assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
    assert.equal(f.switcher.current, null);
    assert.deepEqual(f.calls.filter((call) => call.startsWith('restart')), ['restart held=true', 'restartAvatar held=true']);
  } finally {
    await f.done();
  }
});

test('character.importPackage shares the repairing import reservation with startup role recovery', async () => {
  let hold: CharacterHold | undefined;
  const f = fixture({ recoverRole: async (id, repaired, reservation) => {
    assert.equal(id, 'si');
    assert.equal(repaired, true);
    assert.ok(reservation);
    assert.equal(f.switcher.held, true);
    hold = reservation;
    assert.deepEqual(await f.call('character.removePackage', 'si'),
      { ok: false, reason: '正在切换角色，或另一项导入尚未完成' });
    return { ok: true };
  } });
  try {
    catalog(f, ['si'], 'si');
    const b = batch(f);
    b.listed[1]!.relation = 'damaged';
    f.tool = (_script, args) => args[0] === 'check' ? b.check() : removed(['si']);
    f.picks = [[b.dir, b.x, b.notes]];
    const result = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const install = await f.call('character.importPackage', { step: 'install', token: result.token, items: [{ index: 1, replace: true }] }) as {
      ok: boolean; results: { id: string; outcome: string }[];
    };
    assert.equal(install.ok, true);
    assert.equal(install.results.find((r) => r.id === 'si')?.outcome, 'installed');
    assert.ok(hold);
    const writes = f.tools.filter((call) => call[1] !== 'check');
    assert.deepEqual(writes, [['character_tool.py', 'install', b.sources[1], '--library', LIBRARY(f), '--expect', 'si', '--replace', '--repair']]);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.removePackage of the last character empties the switch, so the next import restarts the children', async () => {
  const f = fixture();
  try {
    catalog(f, ['si'], 'si');
    f.tool = () => removed([]);
    let emptied = 0;
    f.switcher.emptied = () => { emptied += 1; };
    await f.call('character.removePackage', 'si');
    assert.equal(emptied, 1);
  } finally {
    await f.done();
  }
});

test('character.removePackage is busy while the shared MMD library bakes into her, and runs nothing', async () => {
  const b = baking();
  const f = fixture({ mmdSync: b.mmd });
  try {
    catalog(f, ['aster', 'si'], 'si');
    const done = b.start();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: false, reason: 'busy', detail: '正在为角色转换共享库中的 MMD 动作' });
    assert.deepEqual(f.tools, []);
    b.end();
    await done;
  } finally {
    await f.done();
  }
});

/** The agentd receipt for a request scoped to one removal. */
function agentdFake(calls: string[], stage = 'complete'): OpsContext['agentd'] {
  return { runtimePath: join(tmpdir(), 'ui-runtime.json'), json: async (method: string, path: string) => {
    if (method === 'GET') return { status: 200, body: { character: 'si' } };
    calls.push(`${method} ${path}`);
    if (stage === 'unknown') throw new Error('test disconnect');
    const query = new URLSearchParams(path.split('?')[1]);
    const id = query.get('character'), intent = query.get('intent');
    return { status: stage === 'complete' ? 200 : 503, body: { id, intent, stage } };
  } } as unknown as OpsContext['agentd'];
}

test('character.removePackage reports the stage that still needs cleanup or an unconfirmed reply', async () => {
  for (const stage of ['facts', 'state', 'unknown']) {
    const f = fixture({ agentd: agentdFake([], stage) });
    try {
      catalog(f, ['aster', 'si'], 'si');
      f.tool = () => removed(['si']);
      const r = await f.call('character.removePackage', 'aster', true) as { ok: boolean; cleanup: { stage: string; intent: string } };
      assert.equal(r.ok, true);
      assert.equal(r.cleanup.stage, stage);
      assert.equal(f.tools[0]?.at(-1), r.cleanup.intent);
      assert.equal(f.rosters, 1);
    } finally {
      await f.done();
    }
  }
});

test('uninstall cleanup retries carry the original intent and never remove a package again', async () => {
  const intent = 'd36d45b1-e291-46ea-8215-5933cf6f4091';
  const calls: string[] = [];
  const f = fixture({ agentd: agentdFake(calls) });
  try {
    catalog(f, ['aster', 'si'], 'si');
    await f.call('character.removePackage', { id: 'aster', intent });
    assert.deepEqual(calls, [`DELETE /memory?scope=uninstalled_character&character=aster&intent=${intent}`]);
    assert.deepEqual(f.tools, []);
    assert.equal(f.rosters, 0);
  } finally {
    await f.done();
  }
});

/** `id`'s package file at `version` under the fixture's library, as `catalog` names it; its catalog row. */
function packageFile(f: Fixture, id: string, version = '1.0.0') {
  return writeCharacter(LIBRARY(f), { id, version, entries: { 'character.json': definition(id, version) } });
}

test('character.exportPackage: cancelled runs nothing; a failed export keeps the chosen file and leaves no partial one; unknown id', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    packageFile(f, 'aster');
    f.picks = [null];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: false, reason: 'cancelled' });
    assert.deepEqual(f.tools, []);
    // The panel itself must add the extension, so its overwrite question names the file the export replaces.
    assert.deepEqual(f.asked.map((a) => [a.name, a.extensions]), [['aster-1.0.0.acchar', ['acchar']]]);
    const out = join(f.dir, 'kept.acchar');
    writeFileSync(out, 'old');
    f.tool = (_script, args) => (writeFileSync(args[args.indexOf('--output') + 1]!, 'half'), { last: '', status: 2, stderr: 'missing_or_escaping_file: character.json\n' });
    f.picks = [out];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: false, reason: 'missing_or_escaping_file', detail: 'character.json' });
    assert.equal(readFileSync(out, 'utf8'), 'old');
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith('.')), []);
    assert.deepEqual(await f.call('character.exportPackage', 'birch'), { ok: false, reason: 'unknown_character', detail: 'birch' });
    assert.deepEqual(await f.call('character.exportPackage', 7), err('bad_args', 'character.exportPackage'));
  } finally {
    await f.done();
  }
});

test('character.exportPackage keeps the original failure and releases the switch when temporary cleanup fails', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    packageFile(f, 'aster');
    const out = join(f.dir, 'kept.acchar');
    writeFileSync(out, 'old');
    f.picks = [out, out];
    // A directory at the temporary path makes both rename over the chosen file and nonrecursive cleanup fail; Windows
    // refuses that rename only over a read-only file.
    chmodSync(out, 0o444);
    f.tool = (_script, args) => {
      mkdirSync(args[args.indexOf('--output') + 1]!);
      return { last: '{}', status: 0, stderr: '' };
    };
    const failed = await f.call('character.exportPackage', 'aster') as { error: { code: string; detail: string } };
    assert.equal(f.switcher.held, false);
    assert.equal(failed.error.code, 'failed');
    assert.match(failed.error.detail, /rename/);
    assert.equal(readFileSync(out, 'utf8'), 'old');
    assert.ok(f.calls.some((line) => line.startsWith('log character export temporary package cleanup failed')));

    chmodSync(out, 0o644);
    f.tool = (_script, args) => {
      writeFileSync(args[args.indexOf('--output') + 1]!, 'new');
      return { last: '{}', status: 0, stderr: '' };
    };
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: true, file: out, stripped: 0 });
    assert.equal(readFileSync(out, 'utf8'), 'new');
    assert.equal(f.switcher.held, false);
    // The panel's name already ends in the extension, whatever its case: no second one is added.
    const upper = join(f.dir, 'Upper.ACCHAR');
    f.picks = [upper];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: true, file: upper, stripped: 0 });
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith('Upper')), ['Upper.ACCHAR']);
  } finally {
    await f.done();
  }
});

const SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
const catalogFile = (f: Fixture) => join(LIBRARY(f), 'current.json');

/** The catalog of `ids`, each at packages/<id>/<its version in `versions`, else 1.0.0>.acchar. */
function publishFixture(f: Fixture, ids: string[], versions: Record<string, string> = {}) {
  const characters = ids.map((id) => packageFile(f, id, versions[id] ?? '1.0.0'));
  mkdirSync(LIBRARY(f), { recursive: true });
  writeFileSync(catalogFile(f), JSON.stringify({ schema: 'endfield-character-library/v2', characters }));
  return characters;
}

/** character_tool's failure after it replaced the catalog with `id` installed or removed and the directory sync failed. */
function unsyncedReply(id: string): ToolResult {
  return { status: 2, stderr: `${SYNC_UNCONFIRMED}: ${id}\n`, last: '' };
}

function publicationFixture(agentd?: OpsContext['agentd']) {
  let previews = 0;
  const f = fixture({ agentd, preview: { packagesChanged: () => { previews++; } } as unknown as PreviewHost });
  const changes = () => [f.rosters, previews, f.calls.filter((call) => call.startsWith('restart')).length, f.switcher.held];
  return { f, changes };
}

for (const mixed of [false, true]) {
  test(`batch import refreshes sync-unconfirmed visibility ${mixed ? 'alongside a confirmed success' : 'without a confirmed success'}`, async () => {
    const { f, changes } = publicationFixture();
    try {
      f.switcher.current = null;
      publishFixture(f, []);
      const b = batch(f);
      Object.assign(b.listed[1]!, { relation: 'new', installed_version: null });
      b.listed.splice(mixed ? 2 : 1);
      f.picks = [[b.dir, b.x, b.notes]];
      f.tool = (_script, args) => {
        if (args[0] === 'check') return b.check();
        if (args[1] === b.sources[0]) return unsyncedReply('aster');
        assert.equal(args[1], b.sources[1]);
        publishFixture(f, ['aster', 'si']);
        return removed(['aster', 'si']);
      };
      const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
      const reply = await f.call('character.importPackage', { step: 'install', token,
        items: b.listed.map((_, index) => ({ index, replace: false })) }) as {
        ok: boolean; results: { id: string; outcome: string; reason?: string }[];
      };
      assert.equal(reply.ok, true);
      assert.equal(reply.results[0]?.outcome, 'failed');
      assert.equal(reply.results[0]?.reason, SYNC_UNCONFIRMED);
      assert.deepEqual(reply.results.filter((item) => item.outcome === 'installed').map((item) => item.id), mixed ? ['si'] : []);
      assert.deepEqual(changes(), [1, 1, 0, false]);
    } finally {
      await f.done();
    }
  });
}

test('mixed import cannot generically restart on an unconfirmed default when the active replacement succeeded', async () => {
  const { f, changes } = publicationFixture();
  try {
    publishFixture(f, ['aster', 'si'], { aster: '0.9.0' });
    const b = batch(f);
    Object.assign(b.listed[0]!, { relation: 'newer', installed_version: '0.9.0' });
    b.listed.splice(2);
    f.picks = [[b.dir, b.x, b.notes]];
    f.tool = (_script, args) => {
      if (args[0] === 'check') return b.check();
      if (args[1] === b.sources[0]) return unsyncedReply('aster');
      assert.equal(args[1], b.sources[1]);
      return removed(['aster', 'si']);
    };
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const reply = await f.call('character.importPackage', { step: 'install', token, items: [
      { index: 0, replace: true }, { index: 1, replace: true },
    ] }) as { ok: boolean; results: { id: string; outcome: string; reason?: string }[] };
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.results.map((item) => [item.id, item.outcome, item.reason]),
      [['aster', 'failed', SYNC_UNCONFIRMED], ['si', 'installed', undefined]]);
    assert.deepEqual(changes(), [1, 1, 0, false]);
  } finally {
    await f.done();
  }
});

for (const damaged of [false, true]) {
  test(`${damaged ? 'confirmed damaged' : 'forgetting'} removal refreshes sync-unconfirmed visibility without success side effects`, async () => {
    const cleanup: string[] = [];
    const { f, changes } = publicationFixture(agentdFake(cleanup));
    try {
      publishFixture(f, ['si']);
      let emptied = 0;
      f.switcher.emptied = () => { emptied++; };
      f.tool = (_script, args) => {
        if (args[0] === 'damage') return foundDamage(true);
        assert.ok(args.includes(damaged ? '--damaged' : '--cleanup'));
        return unsyncedReply('si');
      };
      if (damaged) await f.call('character.list');
      const reply = await (damaged ? f.call('character.removePackage', { id: 'si', damaged: true })
        : f.call('character.removePackage', 'si', true)) as { ok: boolean; reason: string; cleanup?: unknown };
      assert.equal(reply.ok, false);
      assert.equal(reply.reason, SYNC_UNCONFIRMED);
      assert.equal(reply.cleanup, undefined);
      assert.deepEqual(cleanup, []);
      assert.equal(emptied, 0);
      assert.deepEqual(changes(), [1, 1, 0, false]);
    } finally {
      await f.done();
    }
  });
}

test('character.removePackage answers catalog_changed and removes nothing when the page\'s damage verdict is not the disk\'s', async () => {
  const { f } = publicationFixture();
  try {
    publishFixture(f, ['si']);
    let scanned = true;
    f.tool = (_script, args) => {
      if (args[0] === 'damage') return foundDamage(scanned);
      assert.fail(`ran ${args[0]}`);
    };
    // The page tells this answer apart by the shared constant.
    const changed = { ok: false, reason: CATALOG_CHANGED };
    // Damaged on the page, never read as damaged.
    assert.deepEqual(await f.call('character.removePackage', { id: 'si', damaged: true }), changed);
    await f.call('character.list');
    // Healthy on the page, read as damaged.
    assert.deepEqual(await f.call('character.removePackage', 'si', false), changed);
    // Read as damaged, healthy on disk again.
    scanned = false;
    assert.deepEqual(await f.call('character.removePackage', { id: 'si', damaged: true }), changed);
  } finally {
    await f.done();
  }
});

type Listed = { id: string; damaged?: boolean }[];

test('a package that breaks after a healthy roster read answers catalog_changed before any switch or removal, then lists damaged and uninstalls as such', async () => {
  const { f } = publicationFixture();
  try {
    const [entry] = publishFixture(f, ['si', 'aster']);
    f.switcher.current = 'si';
    let scanned = false;
    f.tool = (_script, args) => {
      if (args[0] === 'damage') return foundDamage(scanned);
      if (args[0] === 'remove') return removed(['aster']);
      assert.fail(`ran ${args[0]}`);
    };
    assert.equal((await f.call('character.list') as Listed).find((c) => c.id === 'si')!.damaged, undefined);
    writeFileSync(join(LIBRARY(f), entry!.package), 'not a package');
    scanned = true;
    assert.deepEqual(await f.call('character.removePackage', 'si', false), { ok: false, reason: 'catalog_changed' });
    assert.deepEqual(f.tools.filter((t) => t[1] === 'remove'), []);
    assert.equal(f.calls.some((c) => c.startsWith('switch')), false);
    assert.equal((await f.call('character.list') as Listed).find((c) => c.id === 'si')!.damaged, true);
    assert.deepEqual(await f.call('character.removePackage', { id: 'si', damaged: true }), { ok: true });
    assert.ok(f.tools.some((t) => t[1] === 'remove' && t.includes('--damaged')));
  } finally {
    await f.done();
  }
});

const MODELS = (f: Fixture) => join(f.dir, 'tmp', 'model-import');
/** model_tool inspect's line for a model file, which `extra` changes. */
const modelLine = (member: string, extra: Record<string, unknown> = {}) => ({ kind: 'model', format: 'vrm1', members: [member], member,
  info: { name: 'Box', author: 'A', version: null, comment: null, license: {}, may_change: false, thumbnail: null },
  body: { bones: true, missing: [], expressions: 14, eyes: true, swings: true }, left_out: [], missing_textures: [], triangles: 12, bytes: 34,
  bases: [{ id: 'si', name: 'Si', usable: true, reason: null, lacks: [] }], base: 'si', ...extra });
const done = (value: unknown): ToolResult => ({ last: JSON.stringify(value), status: 0, stderr: '' });

test('character.import inspect tells what each dropped file holds by model_tool alone; start sends each to its own import', async () => {
  const f = fixture();
  try {
    const at = (name: string) => join(f.dir, name);
    const [vrm, walk, dance, mod, notes, pack] = ['Box.vrm', 'walk.glb', 'dance.zip', 'Mod', 'notes.txt', 'x.acchar'].map(at) as
      [string, string, string, string, string, string];
    f.tool = (script, args) => {
      const scratch = arg(args, '--scratch');
      const picture = (name: string) => { writeFileSync(join(scratch, name), 'png'); return join(scratch, name); };
      if (args[0] === 'inspect') {
        switch (args[1]) {
          case vrm: return done(modelLine('Box.vrm', { info: { name: 'Box', may_change: false, thumbnail: picture('thumbnail.png') } }));
          case walk: return done(modelLine('walk.glb', { also: ['motion', 'dance'], error: { code: 'unsupported_model:no_skeleton', detail: '' } }));
          case dance: return done({ kind: 'dance' });
          case mod: return done({ kind: 'outfit' });
          case notes: return done({ kind: null, error: { code: 'unsupported_model:unknown_file', detail: 'notes.txt' } });
          default: return done({ kind: 'package' });
        }
      }
      if (args[0] === 'check') {
        return done([{ source: pack, id: 'aster', name: '阿斯特', incoming_version: '1.0.0', installed_version: null, relation: 'new',
          installed_imports: { outfits: 0, motions: 0 }, head: picture('head.png'), portrait: null,
          profile: [{ key: 'basic_1', label: '性别', value: { zh: '女' } }], appearances: [{ id: 'default', name: ['默认'] }], motions: 3, expressions: 2,
          voice_languages: ['zh', 1], persona: { zh: '她' }, bytes: 9, origin: { kind: 'model', base: 'si', author: {}, version: null, license: {} } }]);
      }
      if (args[0] === 'mmd-scan') return { last: scanLine(arg(args, '--unpack-to')), status: 0, stderr: '' };
      if (args[0] === 'install') return done({ revision: 1, ids: ['si', 'aster'], not_carried_over: [] });
      return script === 'outfit_tool.py' ? done({ ok: true, appearance: { id: 'mod_1a2b', name: 'Mod' }, warnings: [] }) : { last: MOTION_LINE, status: 0, stderr: '' };
    };
    const drop = handDroppedImport(f.ctx, [vrm, walk, dance, mod, notes, pack]);
    const reply = await f.import({ step: 'inspect', drop }) as { task: string; files: Record<string, unknown>[]; packages: Record<string, unknown>[] };
    assert.deepEqual(reply.files.map((x) => [x.index, x.file, x.kind, x.also, x.error]), [
      [0, 'Box.vrm', 'model', [], null], [1, 'walk.glb', 'model', ['motion', 'dance'], { code: 'unsupported_model:no_skeleton', detail: '' }],
      [2, 'dance.zip', 'dance', [], null], [3, 'Mod', 'outfit', [], null],
      [4, 'notes.txt', null, [], { code: 'unsupported_model:unknown_file', detail: 'notes.txt' }]]);
    const image = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
    assert.deepEqual((reply.files[0]!.model as { info: unknown }).info, { name: 'Box', mayChange: false, thumbnail: image });
    const about = { head: image, portrait: null, profile: [{ key: 'basic_1', label: '性别', value: null }], appearances: [{ id: 'default', name: null }], motions: 3,
      expressions: 2, voiceLanguages: ['zh'], persona: '', bytes: 9, origin: { kind: 'model', base: 'si', author: null, version: null, license: {} } };
    assert.deepEqual([reply.packages[0]!.id, reply.packages[0]!.about], ['aster', about], 'text that is no text is left out');
    assert.deepEqual(readdirSync(MODELS(f)), [], 'the tools\' files are gone');
    assert.ok(f.tools[0]!.includes('--character=si'), 'the current character is the base to start with');
    assert.deepEqual(await f.import({ step: 'inspect', drop }), { ok: false, reason: 'cancelled', detail: '' }, 'a token is used once');
    const { task } = reply;
    f.tools.length = 0;
    for (const [index, as] of [[1, 'motion'], [3, 'outfit']]) {
      assert.equal((await f.import({ step: 'start', task, index, as, character: 'aster' })).reason, 'character_changed', 'she is not the one it was confirmed for');
      assert.equal((await f.import({ step: 'start', task, index, as, character: 'si' })).ok, true);
    }
    const { drop: token } = await f.import({ step: 'start', task, indices: [2, 1], as: 'dance' });
    assert.equal((await f.call('mmd.scan', { drop: token }) as { ok: boolean }).ok, true);
    assert.deepEqual(await f.import({ step: 'start', task, items: [{ index: 0, replace: false }] }), { ok: true, results: [
      { index: 0, source: pack, name: '阿斯特', id: 'aster', outcome: 'installed' }] });
    assert.deepEqual(f.tools.map((t) => [t[0], t[1], t.includes('--source') ? arg(t, '--source') : t[2]]), [['motion_tool.py', 'import', walk],
      ['outfit_tool.py', 'import', mod], ['motion_tool.py', 'mmd-scan', dance], ['character_tool.py', 'install', pack]]);
    assert.equal(arg(f.tools[2]!, '--extra'), walk, 'every file chosen as a dance goes to one scan');
    await assert.rejects(f.import({ step: 'start', task, index: 2, as: 'motion', character: 'si' }), /bad_args/, 'not a kind the file holds');
    await assert.rejects(f.import({ step: 'start', task, indices: [2, 3], as: 'dance' }), /bad_args/, 'not a kind the file holds');
    assert.equal((await f.import({ step: 'start', task: 'other', index: 0, as: 'motion', character: 'si' })).reason, 'scan_gone');
  } finally {
    await f.done();
  }
});

test('character.import inspect: a panel that answers after a later inspection started gives up and leaves that one alone', async () => {
  const f = fixture();
  const read = Promise.withResolvers<void>();
  try {
    const picked = Promise.withResolvers<string[]>(), reading = Promise.withResolvers<void>();
    const late = join(f.dir, 'late.vmd'), dropped = join(f.dir, 'dropped.vmd');
    f.tool = async (_script, args) => {
      if (args[1] === dropped) {
        reading.resolve();
        await read.promise;
      }
      return done({ kind: 'dance' });
    };
    f.picks = [picked.promise];
    const first = f.import({ step: 'inspect', folder: false });
    const second = f.import({ step: 'inspect' }, [dropped]);
    await reading.promise;
    picked.resolve([late]);
    assert.deepEqual(await first, { ok: false, reason: 'cancelled', detail: '' });
    read.resolve();
    const { task } = await second as { task: string };
    assert.equal((await f.import({ step: 'start', task, indices: [0], as: 'dance' })).ok, true);
    assert.ok(!f.tools.some((t) => t[2] === late), 'the late panel\'s file is not read');
  } finally {
    read.resolve();
    await f.done();
  }
});

test('character.importPackage check: a panel that answers after a later check started gives up and leaves that one alone', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    const late = join(f.dir, 'late.acchar');
    f.tool = (_script, args) => (args[0] === 'check' ? b.check() : { last: '{}', status: 0, stderr: '' });
    const picked = Promise.withResolvers<string[]>();
    f.picks = [picked.promise, [b.dir]];
    const first = f.call('character.importPackage', { step: 'check', folder: false });
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    picked.resolve([late]);
    assert.deepEqual(await first, { ok: false, reason: 'cancelled' });
    assert.ok(!f.tools.some((t) => t.includes(late)), 'the late panel\'s package is not checked');
    const reply = await f.call('character.importPackage', { step: 'install', token, items: [{ index: 0, replace: false }] }) as { ok: boolean };
    assert.equal(reply.ok, true, 'the later check still installs');
  } finally {
    await f.done();
  }
});

test('character.import lets go of an inspection once its page ends, its packages are installed or its conversion is cancelled', async () => {
  const f = fixture();
  try {
    const pack = join(f.dir, 'x.acchar'), vrm = join(f.dir, 'Box.vrm');
    let builds = 0;
    f.tool = async (_script, args, _progress, signal) => {
      if (args[0] === 'inspect') return done(args[1] === pack ? { kind: 'package' } : modelLine('Box.vrm'));
      if (args[0] === 'check') {
        return done([{ source: pack, id: 'aster', name: '阿斯特', incoming_version: '1.0.0', installed_version: null, relation: 'new',
          installed_imports: { outfits: 0, motions: 0 }, chains_lost: false, own_model: false, head: null, portrait: null, profile: [],
          appearances: [], motions: 0, expressions: 0, voice_languages: [], persona: {}, bytes: 1, origin: null }]);
      }
      if (args[0] === 'install') return done({ revision: 1, ids: ['aster'], not_carried_over: [] });
      // The first conversion runs until it is cancelled.
      if (builds++ === 0) await new Promise((resolve) => signal!.addEventListener('abort', resolve));
      return { last: '', status: 1, stderr: '' };
    };
    let { task } = await f.import({ step: 'inspect' }, [vrm]) as { task: string };
    f.page.end();
    assert.equal((await f.import({ step: 'inspect', task, index: 0, member: 'Box.vrm' })).reason, 'scan_gone', 'its page ended');
    ({ task } = await f.import({ step: 'inspect' }, [pack]) as { task: string });
    const items = [{ index: 0, replace: false }];
    assert.equal((await f.import({ step: 'start', task, items }) as { results: { outcome: string }[] }).results[0]!.outcome, 'installed');
    assert.equal((await f.import({ step: 'start', task, items })).reason, 'scan_gone', 'its packages are installed');
    ({ task } = await f.import({ step: 'inspect' }, [vrm]) as { task: string });
    const start = f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si' });
    assert.ok(await until(5, () => builds === 1));
    assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: true });
    assert.equal((await start).reason, 'cancelled');
    assert.equal((await f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si' })).reason, 'scan_gone', 'its conversion was cancelled');
    assert.equal(builds, 1);
  } finally {
    await f.done();
  }
});

test('character.import inspect reads a bounded total of pictures: those past it are left out, and every file is still told', async () => {
  const f = fixture();
  try {
    const files = ['A.vrm', 'B.vrm', 'C.vrm'].map((name) => join(f.dir, name));
    f.tool = (_script, args) => {
      const picture = join(arg(args, '--scratch'), 'thumbnail.png');
      writeFileSync(picture, Buffer.alloc(args[1] === files[2] ? 3 : 40 * 1024 * 1024));
      return done(modelLine('Box.vrm', { info: { name: 'Box', may_change: false, thumbnail: picture } }));
    };
    const reply = await f.import({ step: 'inspect' }, files) as { files: { kind: string; error: unknown; model: { info: { thumbnail: string | null } } }[] };
    assert.deepEqual(reply.files.map((x) => [x.kind, x.error, typeof x.model.info.thumbnail]),
      [['model', null, 'string'], ['model', null, 'object'], ['model', null, 'object']]);
  } finally {
    await f.done();
  }
});

test('character.import converts a model while the character can be switched; cancelling ends every process and deletes every file', async () => {
  const f = fixture();
  let grandchild = 0;
  try {
    const tools = join(f.dir, 'tools');
    mkdirSync(tools);
    // A conversion that never ends, with a process of its own that ignores SIGTERM and holds its pipes.
    writeFileSync(join(tools, 'model_tool.mjs'), `
      import { spawn } from 'node:child_process';
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const args = process.argv.slice(2), scratch = args[args.indexOf('--scratch') + 1];
      if (args[0] === 'inspect') console.log(${JSON.stringify(JSON.stringify(modelLine('Box.vrm')))});
      else if (args[0] === 'build') {
        const work = join(scratch, 'character-import-inner');
        mkdirSync(work);
        writeFileSync(join(work, 'half'), 'x');
        const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log(JSON.stringify({ event: "progress", stage: "textures", fraction: 0.2 })); setInterval(() => {}, 1000)'],
          { stdio: 'inherit' });
        writeFileSync(${JSON.stringify(join(f.dir, 'pid'))}, String(child.pid));
        setInterval(() => {}, 1000);
      } else console.log(JSON.stringify({ ok: true, removed: 0 }));
    `);
    f.tool = (script, args, progress, signal) => runAgentdTool(process.execPath, [], tools, script.replace('.py', '.mjs'), args, progress, signal);
    f.switcher.switchOutcome = async (id) => { f.switcher.current = id; return { kind: 'switched' }; };
    const { task } = await f.import({ step: 'inspect' }, [join(f.dir, 'Box.vrm')]) as { task: string };
    const start = f.import({ step: 'start', task, index: 0, as: 'model', name: 'Box', base: 'si' });
    const state = async () => await f.call('character.importState') as { running: boolean; stage: string | null };
    assert.ok(await until(10, async () => (await state()).stage === 'textures'));
    grandchild = Number(readFileSync(join(f.dir, 'pid'), 'utf8'));
    assert.equal(f.switcher.held, false);
    assert.deepEqual(await f.call('character.switchTo', 'aster'), { ok: true });
    assert.deepEqual([readdirSync(MODELS(f)).length, activeToolCount()], [1, 1]);
    assert.deepEqual(await f.import({ step: 'cancel', task: 'other' }), { ok: false });
    assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: true });
    assert.deepEqual([readdirSync(MODELS(f)), activeToolCount(), (await state()).running], [[], 0, false]);
    assert.deepEqual(await start, { ok: false, reason: 'cancelled', detail: '' });
    const alive = () => { try { return process.kill(grandchild, 0); } catch { return false; } };
    assert.ok(await until(5, () => !alive()), 'the process the tool started is gone');
    grandchild = 0;
    assert.equal(f.tools.some((t) => t[1] === 'install'), false);
  } finally {
    try { if (grandchild > 0) process.kill(grandchild, 'SIGKILL'); } catch { /* already gone: keep the assertion's error */ }
    await f.done();
  }
});

test('character.import holds the switch only to install the converted package, which cannot be cancelled; a rebuild replaces and restarts her', async () => {
  const f = fixture();
  try {
    const kept = join(LIBRARY(f), 'user', 'si', 'imports', 'model');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, 'imports.json'), JSON.stringify({ name: 'Box', member: 'Box.vrm', base: { id: 'cedar' } }));
    const installing = Promise.withResolvers<void>(), install = Promise.withResolvers<void>(), converted = Promise.withResolvers<void>();
    f.tool = async (_script, args) => {
      if (args[0] === 'inspect') return done(modelLine('Box.vrm'));
      if (args[0] === 'install') {
        installing.resolve();
        await install.promise;
        return done({ revision: 2, ids: ['si'], not_carried_over: ['挥手'], chain_edits_not_carried_over: 0 });
      }
      converted.resolve();
      return done({ ok: true, character: 'si', name: 'Box', version: '1.0.1', base: 'cedar', package: arg(args, '--out'),
        model: join(arg(args, '--scratch'), 'model'), bytes: 1, left_out: [] });
    };
    const { task } = await f.import({ step: 'inspect', rebuild: 'si' }) as { task: string };
    assert.deepEqual([f.tools[0]![2], f.tools[0]!.includes('--character=cedar')], [join(kept, 'source.zip'), true]);
    f.switcher.busy = true;
    f.tools.length = 0;
    const start = f.import({ step: 'start', task, index: 0, as: 'model', base: 'cedar' });
    await converted.promise;
    await sleep(150);
    assert.deepEqual(f.tools.map((t) => t[1]), ['rebuild'], 'the install waits for the switch under way');
    f.switcher.busy = false;
    await installing.promise;
    assert.equal(f.switcher.held, true);
    assert.deepEqual(await f.import({ step: 'cancel', task }), { ok: false });
    const [made, installed] = f.tools as [string[], string[]];
    assert.deepEqual(made.slice(0, 5), ['model_tool.py', 'rebuild', 'si', '--library', LIBRARY(f)]);
    assert.deepEqual(installed, ['character_tool.py', 'install', arg(made, '--out'), '--library', LIBRARY(f), '--model', join(arg(made, '--scratch'), 'model'), '--replace']);
    install.resolve();
    assert.deepEqual(await start, { ok: true, id: 'si', name: 'Box', leftOut: [], notCarriedOver: ['挥手'], chainEditsNotCarriedOver: 0 },
      'none left out is said, not omitted');
    assert.deepEqual([f.calls.filter((c) => c.startsWith('restartAvatar')), f.rosters, f.switcher.held, readdirSync(MODELS(f))],
      [['restartAvatar held=true'], 1, false, []]);
  } finally {
    await f.done();
  }
});

test('character.import: what an earlier launch left is cleaned once, before the first run makes its files', async () => {
  const f = fixture({ left: (dir) => mkdirSync(join(dir, 'tmp', 'model-import', 'character-import-old'), { recursive: true }) });
  try {
    f.tool = () => done({ kind: 'dance' });
    for (const name of ['a.vmd', 'b.vmd']) await f.import({ step: 'inspect' }, [join(f.dir, name)]);
    assert.deepEqual(f.tools.map((t) => t.slice(0, 2)), [['model_tool.py', 'clean'], ['model_tool.py', 'inspect'], ['model_tool.py', 'inspect']]);
    assert.equal(arg(f.tools[0]!, '--scratch'), MODELS(f));
  } finally {
    await f.done();
  }
});

// Last: the quit's abort is the process's.
test('stopTools stops an import tool still running', async () => {
  const f = fixture();
  try {
    f.picks = [[join(f.dir, 'a.bvh'), join(f.dir, 'b.bvh')]];
    f.tool = (_script, _args, _progress, signal) => new Promise((resolve) => {
      signal!.addEventListener('abort', () => resolve({ last: '', status: -1, stderr: 'stopped' }));
      stopTools();
    });
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'internal', detail: 'stopped' });
  } finally {
    await f.done();
  }
});
