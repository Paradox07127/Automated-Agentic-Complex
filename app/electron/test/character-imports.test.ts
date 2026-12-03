// `character.importMotion`, `importOutfit`, `removeOutfit` and `mmd.scan`, `importScan`, `setMedia`, `detail` against a fake picker,
// fake tools and a fake link.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { flushLogs } from '../src/main/log.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { Actions, AvatarHello } from '../src/common/c3.ts';
import { silentSource } from '../src/common/feed.ts';
import { type ImportProgress, parseProgress } from '../src/common/import-state.ts';
import { MmdSync } from '../src/common/mmd-sync.ts';
import { PageSession } from '../src/common/page.ts';
import { PushSource } from '../src/common/push.ts';
import type { CharacterHold, SwitchOutcome } from '../src/common/switch.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { readCatalog } from '../src/main/config.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { characterOps, dropMmdScans, type ImportPicker, mmdOps, mmdScanRoot } from '../src/main/ops/character.ts';
import type { OpsContext, ToolResult } from '../src/main/ops/context.ts';
import type { PreviewHost } from '../src/main/ops/preview.ts';
import { runAgentdTool } from '../src/main/ops/tools.ts';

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
}

interface Fixture {
  dir: string; link: Link; calls: string[]; tools: string[][];
  switcher: NonNullable<OpsContext['switcher']> & { busy: boolean; current: string | null };
  /** What the picker answers, in order; `files` and `folder` take the next one. */
  picks: (string[] | string | null)[];
  /** The options the picker was asked with. */
  asked: Record<string, unknown>[];
  tool: (script: string, args: string[], progress?: (p: ImportProgress) => void) => ToolResult | Promise<ToolResult>;
  /** `character.onImport`'s events, in order. */
  pushed: unknown[];
  /** `mmd.onSync`'s. */
  synced: unknown[];
  /** Calls of `library.rosterChanged`. */
  rosters: number;
  call(op: string, ...args: unknown[]): Promise<unknown>;
  done(): Promise<void>;
}

function fixture(o: { catalog?: boolean; link?: boolean; host?: () => string; mmdSync?: OpsContext['mmdSync']; preview?: OpsContext['preview'];
  agentd?: OpsContext['agentd']; confirm?: OpsContext['confirm']; recoverRole?: NonNullable<OpsContext['library']>['recoverRole'] } = {}):
  Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'imports-'));
  writeFileSync(join(dir, 'config.json'), '{}');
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
  const f = { dir, link, calls, tools, switcher, picks: [], asked: [], pushed: [], synced: [], rosters: 0,
    tool: () => ({ last: '', status: 1, stderr: 'no tool' }) } as unknown as Fixture;
  const picker: ImportPicker = {
    files: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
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
      const next = f.picks.shift();
      return Array.isArray(next) ? next : [];
    },
    saveAs: async (options) => {
      calls.push(`pick held=${switcher.held}`);
      f.asked.push({ ...options });
      const next = f.picks.shift();
      return typeof next === 'string' ? next : null;
    },
  };
  const ctx: OpsContext = {
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: o.agentd ?? null, store: null,
    diag: null, avatar: o.link === false ? null : link, switcher: o.link === false ? null : switcher, mmdSync: o.mmdSync, preview: o.preview,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => { calls.push(`restart held=${switcher.held}`); }, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => {
        calls.push(`restartAvatar held=${switcher.held}`);
        const hello = link.hello;
        link.hello = null;
        setTimeout(() => { link.hello = hello; }, 50);
      } },
    library: { catalog: o.catalog === false ? null : join(dir, 'library', 'current.json'), launched: 'si', characterName: 'Si',
      hookCommand: '', validationHost: o.host ?? (() => 'host-bin'), rosterChanged: () => { f.rosters += 1; },
      recoverRole: o.recoverRole,
      runTool: async (script, args, progress) => {
        tools.push([script, ...args]);
        calls.push(`tool held=${switcher.held}`);
        return f.tool(script, args, progress);
      } },
    confirm: o.confirm ?? (async () => true),
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, pickPackage: async () => (typeof f.picks[0] === 'string' ? f.picks.shift() as string : null), saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource,
    log: (line) => calls.push(`log ${line}`),
  };
  const ops = new Map(Object.entries({ ...characterOps(ctx, picker), ...mmdOps(ctx, picker, join(dir, 'scans')) }));
  const page = new PageSession((_id, stream, kind, payload) => {
    if (stream === 'character.onImport' && kind === 'event') f.pushed.push(JSON.parse(payload!.data));
    if (stream === 'mmd.onSync' && kind === 'event') f.synced.push(JSON.parse(payload!.data));
  });
  f.call = async (op, ...args) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : { error: reply.error };
  };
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
const BUSY = { ok: false, reason: 'busy', detail: '角色正在切换，或另一个导入还没完成' };
const err = (code: string, detail: string) => ({ error: { code, detail } });

test('character.importMotion asks for the motion and a BGM while holding the switch, runs motion_tool import, restarts the renderer', async () => {
  const f = fixture();
  try {
    const dance = join(f.dir, 'dance.vmd'), song = join(f.dir, 'song.mp3');
    f.picks = [[dance], [song]];
    f.tool = () => ({ last: MOTION_LINE, status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    assert.deepEqual(f.tools, [['motion_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', dance,
      '--bgm', song, '--validate-with', 'host-bin']]);
    assert.deepEqual(f.calls, ['pick held=true', 'pick held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.equal(f.switcher.held, false);
    assert.deepEqual(f.asked.map((a) => [a.title, a.extensions, a.multiple]), [
      ['导入动作', ['vmd', 'bvh', 'glb', 'gltf', 'vrma', 'fbx', 'zip'], true],
      ['选择背景音乐', ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'], false]]);
  } finally {
    await f.done();
  }
});

test('character.importMotion: several files or a ZIP skip the BGM panel; a cancelled BGM panel imports without one', async () => {
  const f = fixture();
  try {
    f.tool = () => ({ last: MOTION_LINE, status: 0, stderr: '' });
    const a = join(f.dir, 'a.vmd'), zip = join(f.dir, 'pack.ZIP'), b = join(f.dir, 'b.vmd');
    f.picks = [[a, zip, b]];
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    f.picks = [[a], []];
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    assert.deepEqual(f.tools.map((t) => t.slice(6)), [
      ['--source', zip, '--extra', a, '--extra', b, '--validate-with', 'host-bin'],
      ['--source', a, '--validate-with', 'host-bin']]);
    assert.equal(f.asked.length, 3);
  } finally {
    await f.done();
  }
});

test('character.importMotion: a cancelled panel is cancelled and runs nothing', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'cancelled' });
    assert.deepEqual(f.tools, []);
    assert.deepEqual(f.calls, ['pick held=true']);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.importMotion: a file of another type is unsupported_format and runs nothing', async () => {
  const f = fixture();
  try {
    f.picks = [[join(f.dir, 'dance.vmd'), join(f.dir, 'notes.txt')]];
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'unsupported_format', detail: 'notes.txt' });
    assert.deepEqual(f.tools, []);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.importMotion passes on motion_tool\'s failure line and does not restart the renderer', async () => {
  const f = fixture();
  try {
    f.picks = [[join(f.dir, 'a.vmd'), join(f.dir, 'b.vmd')]];
    f.tool = () => ({ last: '', status: 1, stderr: 'log\n{"reason": "bad_vmd", "detail": "header"}\n' });
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'bad_vmd', detail: 'header' });
    f.picks = [[join(f.dir, 'a.vmd'), join(f.dir, 'b.vmd')]];
    f.tool = () => ({ last: '{"ok": true}', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importMotion'),
      { ok: false, reason: 'internal', detail: 'motion_tool printed no result: {"ok": true}' });
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), []);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.importMotion: busy while switching or holding, internal without a character, a library or a host', async () => {
  const f = fixture();
  try {
    f.switcher.busy = true;
    assert.deepEqual(await f.call('character.importMotion'), BUSY);
    f.switcher.busy = false;
    f.switcher.held = true;
    assert.deepEqual(await f.call('character.importMotion'), BUSY);
    f.switcher.held = false;
    f.link.currentCharacter = null;
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'internal', detail: '角色还没连上' });
    assert.deepEqual(f.calls, []);
  } finally {
    await f.done();
  }
  const bare = fixture({ catalog: false });
  try {
    assert.deepEqual(await bare.call('character.importMotion'), { ok: false, reason: 'internal', detail: '未配置角色库目录' });
  } finally {
    await bare.done();
  }
  const unlinked = fixture({ link: false });
  try {
    assert.deepEqual(await unlinked.call('character.importMotion'), { ok: false, reason: 'internal', detail: '角色渲染进程未连接（配置异常）' });
  } finally {
    await unlinked.done();
  }
  const hostless = fixture({ host: () => { throw new Error('未配置 Metal 宿主可执行文件'); } });
  try {
    hostless.picks = [[join(hostless.dir, 'a.vmd'), join(hostless.dir, 'b.vmd')]];
    assert.deepEqual(await hostless.call('character.importMotion'),
      { ok: false, reason: 'validate_failed', detail: '未配置 Metal 宿主可执行文件' });
    assert.deepEqual(hostless.tools, []);
  } finally {
    await hostless.done();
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

test('mmd.scan asks for files or a folder without holding the switch, scans into a fresh folder under the scan root, answers in camelCase', async () => {
  const f = fixture();
  try {
    scanTool(f);
    const pack = join(f.dir, 'サンプルダンス');
    f.picks = [[pack, join(f.dir, 'inst.wav')]];
    const reply = await f.call('mmd.scan', { folder: false }) as { ok: true; token: string; scan: Record<string, unknown> };
    assert.equal(reply.ok, true);
    assert.equal(typeof reply.token, 'string');
    const unpack = arg(f.tools[0]!, '--unpack-to');
    assert.deepEqual(f.tools[0], ['motion_tool.py', 'mmd-scan', '--source', pack, '--extra', join(f.dir, 'inst.wav'), '--unpack-to', unpack]);
    assert.equal(dirname(unpack), SCANS(f));
    assert.deepEqual(reply.scan.suggested, { body: 0, face: 0, camera: 0, audio: 0, bgmStartS: -0.633 });
    assert.deepEqual((reply.scan.bodies as unknown[])[0], { path: join(unpack, 'a[f-19].vmd'), name: 'a[f-19].vmd', label: 'SampleDancerA',
      model: 'サンプルモデルA', durationS: 223.33, placeFrame: -19, hasMorph: true });
    assert.deepEqual(f.calls, ['pick held=false', 'tool held=false']);
    assert.deepEqual(f.asked, [{ title: '导入 MMD 舞蹈', message: '选择 MMD 工程文件夹、ZIP 压缩包，或 VMD 与音频文件；支持多选',
      extensions: ['vmd', 'zip', 'wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'], folder: false }]);
    f.picks = [[pack]];
    await f.call('mmd.scan', { folder: true });
    assert.equal(f.asked[1]!.folder, true);
  } finally {
    await f.done();
  }
});

test('mmd.scan keeps one scan: a new scan or mmd.dropScan deletes the folder of the one before; another token drops nothing', async () => {
  const f = fixture();
  try {
    scanTool(f);
    f.picks = [[join(f.dir, 'a.zip')], [join(f.dir, 'b.zip')]];
    const first = await f.call('mmd.scan', { folder: false }) as { token: string };
    const one = arg(f.tools[0]!, '--unpack-to');
    assert.equal(existsSync(one), true);
    const second = await f.call('mmd.scan', { folder: false }) as { token: string };
    const two = arg(f.tools[1]!, '--unpack-to');
    assert.notEqual(second.token, first.token);
    assert.notEqual(two, one);
    assert.deepEqual([existsSync(one), existsSync(two)], [false, true]);
    assert.equal(await f.call('mmd.dropScan', first.token), null);
    assert.equal(existsSync(two), true);
    assert.equal(await f.call('mmd.dropScan', second.token), null);
    assert.deepEqual(readdirSync(SCANS(f)), []);
    assert.deepEqual(await f.call('mmd.importScan', { token: second.token, items: [{ body: 0, title: 'x' }], face: null, camera: null,
      audio: null, bgmStartS: null, project: 'x' }), { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入', actions: [] });
  } finally {
    await f.done();
  }
});

test('each support dir has its own scan root under the temporary folder; dropMmdScans deletes every scan under one', async () => {
  const f = fixture();
  try {
    assert.equal(mmdScanRoot(f.dir).startsWith(tmpdir()), true);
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

test('mmd.scan: a cancelled panel runs nothing; a failed scan deletes its folder and passes on the reason; a missing component asks nothing', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.call('mmd.scan', { folder: false }), { ok: false, reason: 'cancelled' });
    assert.deepEqual(f.tools, []);
    f.picks = [[join(f.dir, 'a.zip')]];
    f.tool = (_script, args) => {
      mkdirSync(arg(args, '--unpack-to'));
      return { last: '', status: 1, stderr: '{"reason": "bad_vmd", "detail": "no body motion"}\n' };
    };
    assert.deepEqual(await f.call('mmd.scan', { folder: false }), { ok: false, reason: 'bad_vmd', detail: 'no body motion' });
    assert.deepEqual(readdirSync(SCANS(f)), []);
    assert.deepEqual(await f.call('mmd.scan', 'x'), err('bad_args', 'mmd.scan'));
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ missing_components: { 'runtime.python': 'componentMissing' } }));
    assert.deepEqual(await f.call('mmd.scan', { folder: false }), { ok: false, reason: 'internal', detail: '缺 runtime.python 组件' });
    assert.equal(f.asked.length, 2);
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
        '--title=サンプル · SampleDancerA', '--project=サンプルダンス', '--role=SampleDancerA', '--validate-with', 'host-bin'],
      ['motion_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', join(unpack, 'b[f-19].vmd'), ...tail,
        '--title=サンプル · SampleDancerB', '--project=サンプルダンス', '--role=SampleDancerB', '--validate-with', 'host-bin']]);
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

test('mmd.importScan: a plan that does not fit the scan is bad_args and keeps it; busy while switching keeps it too', async () => {
  const f = fixture();
  try {
    scanTool(f);
    f.picks = [[join(f.dir, 'pack.zip')]];
    const { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token, face: 3 }), err('bad_args', 'mmd.importScan'));
    f.switcher.busy = true;
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token }), { ...BUSY, actions: [] });
    f.switcher.busy = false;
    assert.equal(f.tools.length, 1);
    assert.equal((await f.call('mmd.importScan', { ...PLAN, token }) as { ok: boolean }).ok, true);
  } finally {
    await f.done();
  }
});

test('mmd.pickScanAudio adds music from outside the scan once, and mmd.importScan of its index sends that file as the bgm', async () => {
  const f = fixture();
  try {
    scanTool(f);
    f.picks = [[join(f.dir, 'pack.zip')]];
    const { token, scan } = await f.call('mmd.scan', { folder: false }) as { token: string; scan: { audio: unknown[] } };
    const song = join(f.dir, 'elsewhere', 'off vocal.wav');
    f.picks = [[song], [song]];
    const audio = [...scan.audio, { path: song, name: 'off vocal.wav' }];
    const picked = await f.call('mmd.pickScanAudio', token) as { ok: true; scan: { audio: unknown[] }; audio: number };
    assert.deepEqual([picked.ok, picked.scan.audio, picked.audio], [true, audio, 1]);
    assert.deepEqual(f.asked.at(-1), { title: '选择配套音频', message: '选择与该舞蹈同步播放的音频文件', extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'],
      multiple: false });
    const again = await f.call('mmd.pickScanAudio', token) as { scan: { audio: unknown[] }; audio: number };
    assert.deepEqual([again.scan.audio, again.audio], [audio, 1]);
    assert.equal((await f.call('mmd.importScan', { ...PLAN, items: [PLAN.items[0]], token, audio: 1 }) as { ok: boolean }).ok, true);
    assert.equal(arg(f.tools[1]!, '--bgm'), song);
  } finally {
    await f.done();
  }
});

test('mmd.pickScanAudio: a cancelled panel is cancelled and keeps the list; another token is scan_gone and asks nothing; no token is bad_args', async () => {
  const f = fixture();
  try {
    scanTool(f);
    f.picks = [[join(f.dir, 'pack.zip')]];
    const { token } = await f.call('mmd.scan', { folder: false }) as { token: string };
    assert.deepEqual(await f.call('mmd.pickScanAudio', token), { ok: false, reason: 'cancelled' });
    assert.deepEqual(await f.call('mmd.importScan', { ...PLAN, token, audio: 1 }), err('bad_args', 'mmd.importScan'));
    const asked = f.asked.length;
    assert.deepEqual(await f.call('mmd.pickScanAudio', 'other'), { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' });
    assert.equal(f.asked.length, asked);
    assert.deepEqual(await f.call('mmd.pickScanAudio', 1), err('bad_args', 'mmd.pickScanAudio'));
  } finally {
    await f.done();
  }
});

const MEDIA_LINE = JSON.stringify({ ok: true, character: 'si', version: '1.0.2', action: { id: 'mmd_1', title: 'サンプル', duration_s: 223.3, has_bgm: true } });

test('mmd.setMedia picks the music while holding the switch, runs mmd-media with the offset, restarts her; none runs --no-bgm', async () => {
  const f = fixture();
  try {
    f.tool = () => ({ last: MEDIA_LINE, status: 0, stderr: '' });
    const song = join(f.dir, 'off vocal.wav');
    f.picks = [[song]];
    const changed = { ok: true, action: { id: 'mmd_1', title: 'サンプル', durationS: 223.3, hasBgm: true, format: 'vmd', warnings: [] } };
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'pick', bgmStartS: -0.633 }), changed);
    assert.deepEqual(f.asked, [{ title: '选择配套音频', message: '选择与该舞蹈同步播放的音频文件',
      extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'], multiple: false }]);
    assert.deepEqual(f.calls, ['pick held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'none', bgmStartS: null }), changed);
    assert.deepEqual(f.tools, [
      ['motion_tool.py', 'mmd-media', '--library', LIBRARY(f), '--character', 'si', '--action=mmd_1', '--bgm', song, '--bgm-start=-0.633',
        '--validate-with', 'host-bin'],
      ['motion_tool.py', 'mmd-media', '--library', LIBRARY(f), '--character', 'si', '--action=mmd_1', '--no-bgm', '--validate-with', 'host-bin']]);
    assert.equal(f.asked.length, 1);
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'pick', bgmStartS: 0 }), { ok: false, reason: 'cancelled' });
    f.tool = () => ({ last: '', status: 1, stderr: '{"reason": "unknown_action", "detail": "mmd_1"}' });
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'none', bgmStartS: null }), { ok: false, reason: 'unknown_action', detail: 'mmd_1' });
    for (const [id, media] of [['', { bgm: 'none', bgmStartS: null }], ['mmd_1', { bgm: 'x', bgmStartS: null }], ['mmd_1', { bgm: 'none', bgmStartS: '1' }]]) {
      assert.deepEqual(await f.call('mmd.setMedia', id, media), err('bad_args', 'mmd.setMedia'));
    }
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

const DETAIL_LINE = JSON.stringify({ ok: true, detail: { id: 'mmd_1', source: '愛包.vmd',
  face: { mapped: ['あ'], unmapped: ['てへぺろ'], blink_from_dance: true }, camera: { cuts: [3.867, 6.1], fov_deg: [10, 45] },
  bgm: { name: 'inst.wav', offset_s: null }, lanes: { bins: 600, mouth: [0, 0.5], loudness: null } } });

test('mmd.detail runs mmd-detail on the current character without holding the switch and answers in camelCase', async () => {
  const f = fixture();
  try {
    f.tool = () => ({ last: DETAIL_LINE, status: 0, stderr: '' });
    assert.deepEqual(await f.call('mmd.detail', 'mmd_1'), { ok: true, detail: { id: 'mmd_1', source: '愛包.vmd',
      face: { mapped: ['あ'], unmapped: ['てへぺろ'], blinkFromDance: true }, camera: { cuts: [3.867, 6.1], fovDeg: [10, 45] },
      bgm: { name: 'inst.wav', offsetS: null }, lanes: { bins: 600, mouth: [0, 0.5], loudness: null } } });
    assert.deepEqual(f.tools, [['motion_tool.py', 'mmd-detail', '--library', LIBRARY(f), '--character', 'si', '--action=mmd_1']]);
    assert.deepEqual(f.calls, ['tool held=false']);
    f.tool = () => ({ last: JSON.stringify({ ok: true, detail: { id: 'mmd_1', source: null } }), status: 0, stderr: '' });
    assert.equal(((await f.call('mmd.detail', 'mmd_1')) as { reason: string }).reason, 'internal');
    f.tool = () => ({ last: '', status: 2, stderr: '{"ok": false, "reason": "unknown_action", "detail": "mmd_1"}' });
    assert.deepEqual(await f.call('mmd.detail', 'mmd_1'), { ok: false, reason: 'unknown_action', detail: 'mmd_1' });
    assert.deepEqual(await f.call('mmd.detail', 1), err('bad_args', 'mmd.detail'));
    assert.deepEqual(await f.call('mmd.detail', ''), err('bad_args', 'mmd.detail'));
    assert.deepEqual(await f.call('mmd.detail', 'x'.repeat(65)), err('bad_args', 'mmd.detail'));
    assert.equal(f.tools.length, 3);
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
    assert.deepEqual(f.tools, [['outfit_tool.py', 'import', '--library', LIBRARY(f), '--character', 'si', '--source', mod,
      '--validate-with', 'host-bin']]);
    assert.deepEqual(f.calls, ['pick held=true', 'tool held=true', 'restartAvatar held=true']);
    assert.equal(f.asked[0]!.title, '导入外观模组');
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.importOutfit rejects with cancelled, outfit_tool\'s reason after the folder name, busy and internal', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.call('character.importOutfit'), err('cancelled', 'character.importOutfit'));
    f.picks = [join(f.dir, 'Red Coat')];
    f.tool = () => ({ last: '', status: 1, stderr: '{"reason": "texture_mismatch", "detail": "texture_mismatch:body:x"}' });
    assert.deepEqual(await f.call('character.importOutfit'), err('texture_mismatch', 'Red Coat: texture_mismatch:body:x'));
    f.picks = [join(f.dir, 'Red Coat')];
    f.tool = () => ({ last: '', status: 1, stderr: 'Traceback\n  boom\n' });
    assert.deepEqual(await f.call('character.importOutfit'), err('internal', 'Red Coat: Traceback\n  boom'));
    f.picks = [join(f.dir, 'Red Coat')];
    f.tool = () => ({ last: 'done', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importOutfit'), err('internal', 'outfit_tool printed no result: done'));
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), []);
    f.switcher.busy = true;
    assert.deepEqual(await f.call('character.importOutfit'), err('busy', '角色正在切换，或另一个导入还没完成'));
    assert.equal(f.asked.length, 4);
  } finally {
    await f.done();
  }
  const bare = fixture({ catalog: false });
  try {
    assert.deepEqual(await bare.call('character.importOutfit'), err('internal', '未配置角色库目录'));
  } finally {
    await bare.done();
  }
});

test('character.removeOutfit runs outfit_tool remove, moves a remembered look on it to her first appearance, restarts', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'state.json'), JSON.stringify({ last_appearance: { si: 'mod_1', cedar: 'mod_1' } }));
    f.tool = () => ({ last: '{"ok": true}', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_1'), { ok: true, appearance: { id: 'mod_1' } });
    assert.deepEqual(f.tools, [['outfit_tool.py', 'remove', '--library', LIBRARY(f), '--character', 'si', '--appearance', 'mod_1',
      '--validate-with', 'host-bin']]);
    assert.deepEqual(f.calls, ['tool held=true', 'restartAvatar held=true']);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')).last_appearance, { si: 'default', cedar: 'mod_1' });
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_2'), { ok: true, appearance: { id: 'mod_2' } });
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'state.json'), 'utf8')).last_appearance, { si: 'default', cedar: 'mod_1' });
  } finally {
    await f.done();
  }
});

test('character.removeOutfit: bad_args for a bad id, outfit_tool\'s reason, busy, internal without a library', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.call('character.removeOutfit', 'si', ''), err('bad_args', 'character.removeOutfit'));
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'x'.repeat(65)), err('bad_args', 'character.removeOutfit'));
    f.tool = () => ({ last: '', status: 1, stderr: '{"reason": "not_imported", "detail": "default"}' });
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'default'), err('not_imported', 'default'));
    assert.deepEqual(f.calls.filter((c) => c.startsWith('restartAvatar')), []);
    f.switcher.held = true;
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_1'), err('busy', '角色正在切换，或另一个导入还没完成'));
    assert.equal(f.tools.length, 1);
  } finally {
    await f.done();
  }
  const bare = fixture({ catalog: false });
  try {
    assert.deepEqual(await bare.call('character.removeOutfit', 'si', 'mod_1'), err('internal', '未配置角色库目录'));
  } finally {
    await bare.done();
  }
});

const IDLE = { running: false, kind: null, title: null, stage: null, fraction: 0 };
const state = (kind: string, title: string, stage: string | null, fraction: number) => ({ running: true, kind, title, stage, fraction });

test('character.importMotion reports the source\'s name, each progress line that moves the bar and the reload, then idle', async () => {
  const f = fixture();
  try {
    assert.equal(await f.call('character.onImport', 1), null);
    assert.deepEqual(f.pushed, []);
    const zip = join(f.dir, 'dance.v2.ZIP');
    f.picks = [[join(f.dir, 'a.vmd'), zip]];
    const during: unknown[] = [];
    f.tool = async (_script, _args, progress) => {
      during.push(await f.call('character.importState'));
      progress!({ stage: 'read', fraction: 0 });
      progress!({ stage: 'read', fraction: 0.004 });
      progress!({ stage: 'retarget', fraction: 0.4 });
      during.push(await f.call('character.importState'));
      return { last: MOTION_LINE, status: 0, stderr: '' };
    };
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    assert.deepEqual(during, [state('motion', 'dance.v2', null, 0), state('motion', 'dance.v2', 'retarget', 0.4)]);
    assert.deepEqual(f.pushed, [state('motion', 'dance.v2', null, 0), state('motion', 'dance.v2', 'read', 0),
      state('motion', 'dance.v2', 'retarget', 0.4), state('motion', 'dance.v2', 'reload', 1), IDLE]);
    assert.deepEqual(await f.call('character.importState'), IDLE);
  } finally {
    await f.done();
  }
});

test('mmd.setMedia and character.importOutfit report as mmd and outfit; outfit\'s title is the folder\'s whole name', async () => {
  const f = fixture();
  try {
    await f.call('character.onImport', 1);
    f.picks = [[join(f.dir, 'walk.wav')], join(f.dir, 'Red.Coat')];
    f.tool = (script, _args, progress) => {
      progress!({ stage: 'publish', fraction: 0.9 });
      return script === 'outfit_tool.py'
        ? { last: JSON.stringify({ ok: true, appearance: { id: 'mod_1a2b', name: 'Red Coat' } }), status: 0, stderr: '' }
        : { last: JSON.stringify({ ok: true, character: 'si', version: '1.0.2', action: { id: 'mmd_1', title: 'dance', duration_s: 12.5, has_bgm: true } }),
          status: 0, stderr: '' };
    };
    assert.equal((await f.call('mmd.setMedia', 'mmd_1', { bgm: 'pick', bgmStartS: null }) as { ok: boolean }).ok, true);
    assert.equal((await f.call('character.importOutfit') as { ok: boolean }).ok, true);
    assert.deepEqual(f.pushed, [state('mmd', 'walk', null, 0), state('mmd', 'walk', 'publish', 0.9), state('mmd', 'walk', 'reload', 1), IDLE,
      state('outfit', 'Red.Coat', null, 0), state('outfit', 'Red.Coat', 'publish', 0.9), state('outfit', 'Red.Coat', 'reload', 1), IDLE]);
  } finally {
    await f.done();
  }
});

test('a failed import goes idle without the reload; a cancelled panel or a busy switch reports nothing; a new subscriber gets the last state', async () => {
  const f = fixture();
  try {
    await f.call('character.onImport', 1);
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'cancelled' });
    f.switcher.busy = true;
    assert.deepEqual(await f.call('character.importOutfit'), err('busy', '角色正在切换，或另一个导入还没完成'));
    f.switcher.busy = false;
    assert.deepEqual(f.pushed, []);
    f.picks = [join(f.dir, 'Red Coat')];
    f.tool = (_script, _args, progress) => {
      progress!({ stage: 'read', fraction: 0.1 });
      return { last: '', status: 1, stderr: '{"reason": "texture_mismatch", "detail": "x"}' };
    };
    assert.deepEqual(await f.call('character.importOutfit'), err('texture_mismatch', 'Red Coat: x'));
    assert.deepEqual(f.pushed, [state('outfit', 'Red Coat', null, 0), state('outfit', 'Red Coat', 'read', 0.1), IDLE]);
    await f.call('character.onImport', 2);
    assert.deepEqual(f.pushed.slice(3), [IDLE]);
  } finally {
    await f.done();
  }
});

test('character.removeOutfit reports no progress', async () => {
  const f = fixture();
  try {
    await f.call('character.onImport', 1);
    f.tool = (_script, _args, progress) => {
      assert.equal(progress, undefined);
      return { last: '{"ok": true}', status: 0, stderr: '' };
    };
    assert.deepEqual(await f.call('character.removeOutfit', 'si', 'mod_1'), { ok: true, appearance: { id: 'mod_1' } });
    assert.deepEqual(f.pushed, []);
  } finally {
    await f.done();
  }
});

test('a missing agentd or runtime.python component fails the imports before their panels', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ missing_components: { renderer: 'componentMissing',
      'runtime.python': 'componentMissing' } }));
    const missing = '缺 runtime.python 组件';
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'internal', detail: missing });
    assert.deepEqual(await f.call('mmd.setMedia', 'mmd_1', { bgm: 'pick', bgmStartS: null }), { ok: false, reason: 'internal', detail: missing });
    assert.deepEqual(await f.call('character.importOutfit'), err('internal', missing));
    assert.deepEqual(await f.call('character.importPackage'), { ok: false, reason: `角色包导入失败：${missing}` });
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ missing_components: { agentd: 'lockInvalid', 'runtime.python': 'componentMissing' } }));
    assert.deepEqual(await f.call('character.importOutfit'), err('internal', '缺 agentd 组件'));
    assert.deepEqual(f.asked, []);
    assert.deepEqual(f.tools, []);
    assert.equal(f.switcher.held, false);
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ missing_components: { renderer: 'componentMissing' } }));
    assert.deepEqual(await f.call('character.importMotion'), { ok: false, reason: 'cancelled' });
    assert.equal(f.asked.length, 1);
  } finally {
    await f.done();
  }
});

test('a fake tool\'s progress lines reach character.onImport in order through runAgentdTool', async () => {
  const f = fixture();
  try {
    const lines = ['read', 'retarget', 'publish'].map((stage, i) => JSON.stringify({ event: 'progress', stage, fraction: i / 2 }));
    writeFileSync(join(f.dir, 'motion_tool.py'), `process.stdout.write(${JSON.stringify([...lines, MOTION_LINE].join('\n') + '\n')});\n`);
    f.tool = (script, args, progress) => runAgentdTool(process.execPath, [], f.dir, script, args, progress);
    await f.call('character.onImport', 1);
    f.picks = [[join(f.dir, 'a.vmd'), join(f.dir, 'b.vmd')]];
    assert.deepEqual(await f.call('character.importMotion'), { ok: true, action: ACTION });
    assert.deepEqual(f.pushed, [state('motion', 'a', null, 0), state('motion', 'a', 'read', 0), state('motion', 'a', 'retarget', 0.5),
      state('motion', 'a', 'publish', 1), state('motion', 'a', 'reload', 1), IDLE]);
  } finally {
    await f.done();
  }
});

test('character.importPackage: the folder\'s name, the tool\'s stages, reload, then idle; a failed tool ends idle without reload', async () => {
  const f = fixture();
  try {
    const lines = ['read', 'validate', 'write', 'publish'].map((stage, i) => JSON.stringify({ event: 'progress', stage, fraction: i / 4 }));
    f.tool = async (_script, _args, progress) => {
      for (const line of lines) progress?.(parseProgress(line)!);
      return { last: JSON.stringify({ revision: 'r', ids: ['si'] }), status: 0, stderr: '' };
    };
    await f.call('character.onImport', 1);
    f.picks = [join(f.dir, 'jsspsi-1.2.105')];
    assert.deepEqual(await f.call('character.importPackage'), { ok: true });
    assert.deepEqual(f.pushed, [state('package', 'jsspsi-1.2.105', null, 0), state('package', 'jsspsi-1.2.105', 'read', 0),
      state('package', 'jsspsi-1.2.105', 'validate', 0.25), state('package', 'jsspsi-1.2.105', 'write', 0.5), state('package', 'jsspsi-1.2.105', 'publish', 0.75),
      state('package', 'jsspsi-1.2.105', 'reload', 1), IDLE]);
    f.pushed.length = 0;
    f.tool = async () => ({ last: '', status: 2, stderr: 'progress line\narchive_unindexed_payload: runtime/extra.bin\n' });
    f.picks = [join(f.dir, 'si.endfield-character')];
    assert.deepEqual(await f.call('character.importPackage'), { ok: false, reason: 'archive_unindexed_payload', detail: 'runtime/extra.bin' });
    assert.deepEqual(f.pushed, [state('package', 'si', null, 0), IDLE]);
    // Logged and recorded as import_failed.
    assert.ok(f.calls.includes(`log character import ${join(f.dir, 'si.endfield-character')} failed: archive_unindexed_payload: runtime/extra.bin`), f.calls.join('\n'));
    await flushLogs();
    const records = readFileSync(join(f.dir, 'logs', 'error.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(records.map((r) => [r.component, r.code, r.message, r.detail]), [['shell', 'import_failed', 'archive_unindexed_payload', 'runtime/extra.bin']]);
  } finally {
    await f.done();
  }
});

/** A picked folder `batch` and two picked files, and character_tool's check of them: the folder's `a.endfield-character`,
 *  package folder `b` and `d.endfield-character`, then `x.endfield-character` and `notes.txt`. `check(args)` answers the check
 *  of the picked paths, and of one of them again before its install. */
function batch(f: Fixture) {
  const dir = join(f.dir, 'batch');
  const x = join(f.dir, 'x.endfield-character'), notes = join(f.dir, 'notes.txt');
  const sources = [join(dir, 'a.endfield-character'), join(dir, 'b'), join(dir, 'd.endfield-character'), x, notes];
  const row = (id: string, name: string, incoming: string, installed: string | null, relation: string) =>
    ({ id, name, incoming_version: incoming, installed_version: installed, relation });
  const rows = [row('aster', '阿斯特', '1.0.0', null, 'new'), row('si', '斯', '1.2.116', '1.2.105', 'newer'),
    row('cedar', '陈', '1.0.0', '1.0.0', 'same'), row('birch', '桦', '0.9.0', '1.0.0', 'older'), { error: 'unsupported_package_file' }];
  const listed: Record<string, unknown>[] = rows.map((r, i) => ({ source: sources[i], ...r }));
  const sha = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const confirmation = (r: Record<string, unknown>) =>
    `${sha([r.id, r.name, r.incoming_version])}.${sha([r.id, r.installed_version, r.relation])}`;
  const check = (args: string[]): ToolResult => {
    const selected = args.indexOf('--library') === 2 ? listed.filter((r) => r.source === args[1]) : listed;
    return { status: 0, stderr: '', last: JSON.stringify(selected.map((r) => 'error' in r ? r : { ...r, confirmation: confirmation(r) })) };
  };
  return { dir, x, notes, sources, listed, check, confirmation };
}

test('character.importPackage check: a folder\'s packages and the picked files, each with its relation to the installed one', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : { last: '', status: 1, stderr: 'unexpected' });
    f.picks = [[b.dir, b.x, b.notes]];
    const reply = await f.call('character.importPackage', { step: 'check', folder: false }) as { ok: boolean; token: string; candidates: unknown[] };
    assert.deepEqual(f.asked, [{ title: '导入角色',
      message: '选择 .endfield-character 角色包、角色目录里的 character.json、包含 character.json 的目录，或存放多个角色的文件夹；支持多选',
      extensions: ['endfield-character', 'json'], folder: false }]);
    assert.deepEqual(f.tools, [['character_tool.py', 'check', b.dir, b.x, b.notes, '--library', LIBRARY(f)]]);
    assert.equal(reply.ok, true);
    assert.equal(typeof reply.token, 'string');
    assert.deepEqual(reply.candidates, [
      { index: 0, source: b.sources[0], file: 'a.endfield-character', id: 'aster', name: '阿斯特', incomingVersion: '1.0.0', installedVersion: null, relation: 'new' },
      { index: 1, source: b.sources[1], file: 'b', id: 'si', name: '斯', incomingVersion: '1.2.116', installedVersion: '1.2.105', relation: 'newer' },
      { index: 2, source: b.sources[2], file: 'd.endfield-character', id: 'cedar', name: '陈', incomingVersion: '1.0.0', installedVersion: '1.0.0', relation: 'same' },
      { index: 3, source: b.x, file: 'x.endfield-character', id: 'birch', name: '桦', incomingVersion: '0.9.0', installedVersion: '1.0.0', relation: 'older' },
      { index: 4, source: b.notes, file: 'notes.txt', error: 'unsupported_package_file' },
    ]);
    f.picks = [[]];
    assert.deepEqual(await f.call('character.importPackage', { step: 'check', folder: true }), { ok: false, reason: 'cancelled' });
    f.picks = [[join(b.dir, 'c')]];
    f.tool = () => ({ last: '[]', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.importPackage', { step: 'check', folder: true }), { ok: false, reason: '所选位置没有角色包' });
    f.picks = [[b.x]];
    f.tool = () => ({ last: '', status: 2, stderr: 'Traceback (most recent call last):\nRuntimeError: boom\n' });
    assert.deepEqual(await f.call('character.importPackage', { step: 'check', folder: false }),
      { ok: false, reason: 'internal_error', detail: 'Traceback (most recent call last):\nRuntimeError: boom' });
    assert.deepEqual(await f.call('character.importPackage', { step: 'scan' }), err('bad_args', 'character.importPackage'));
  } finally {
    await f.done();
  }
});

test('character.importPackage install: the chosen candidates in turn as 第 i/N 个, replacing where asked, one roster refresh and one restart', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : args[1] === b.sources[0]
      ? { last: '', status: 2, stderr: 'pack_rejected: host: FAIL exit 78\n' } : { last: '{}', status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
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
      ['character_tool.py', 'check', b.sources[0], '--library', LIBRARY(f)],
      ['character_tool.py', 'install', b.sources[0], '--library', LIBRARY(f), '--validate-with', 'host-bin', '--confirmation', b.confirmation(b.listed[0]!)],
      ['character_tool.py', 'check', b.sources[1], '--library', LIBRARY(f)],
      ['character_tool.py', 'install', b.sources[1], '--library', LIBRARY(f), '--validate-with', 'host-bin', '--confirmation', b.confirmation(b.listed[1]!), '--replace']]);
    assert.equal(f.rosters, 1);
    assert.deepEqual(f.calls, ['tool held=true', 'tool held=true', `log character import ${b.sources[0]} failed: pack_rejected: host: FAIL exit 78`,
      'tool held=true', 'tool held=true', 'restartAvatar held=true'],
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

test('character.importPackage install: a failed last package still refreshes the roster and the preview once; nothing installed refreshes nothing', async () => {
  let previews = 0;
  const f = fixture({ preview: { packagesChanged: () => { previews += 1; } } as unknown as PreviewHost });
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : args[1] === b.x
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

test('character.importPackage install: a package whose check no longer reads as confirmed is not installed', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : { last: '{}', status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    // While the dialog is open, folder `b` is rebuilt for another character and the installed birch gains an outfit.
    Object.assign(b.listed[1]!, { id: 'aster', name: '阿斯特', relation: 'new', installed_version: null });
    Object.assign(b.listed[3]!, { installed_version: '1.0.1' });
    f.tools.length = 0;
    const reply = await f.call('character.importPackage', { step: 'install', token,
      items: [{ index: 1, replace: true }, { index: 3, replace: true }] }) as { results: { outcome: string; reason?: string }[] };
    assert.deepEqual(reply.results.filter((r) => r.outcome !== 'skipped'), [
      { index: 1, source: b.sources[1], name: '斯', id: 'si', outcome: 'failed', reason: '识别结果已失效，请重新导入' },
      { index: 3, source: b.x, name: '桦', id: 'birch', outcome: 'failed', reason: '识别结果已失效，请重新导入' },
      { index: 4, source: b.notes, name: 'notes.txt', id: null, outcome: 'failed', reason: 'unsupported_package_file' }]);
    assert.ok(!f.tools.some((t) => t[1] === 'install'), JSON.stringify(f.tools));
  } finally {
    await f.done();
  }
});

test('character.importPackage check refuses a tool that provides no valid confirmation', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    const known = b.confirmation(b.listed[1]!);
    for (const confirmation of [undefined, '0'.repeat(64), b.confirmation(b.listed[0]!) + '\n']) {
      f.picks = [[b.dir, b.x, b.notes]];
      f.tool = () => ({ last: JSON.stringify([{ ...b.listed[0], confirmation }, { ...b.listed[1], confirmation: known }]), status: 0, stderr: '' });
      const result = await f.call('character.importPackage', { step: 'check', folder: false }) as Record<string, unknown>;
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'internal_error');
      assert.equal(Object.hasOwn(result, 'token'), false);
      assert.ok(!JSON.stringify(result).includes(known));
    }
    assert.deepEqual(f.tools.map((args) => args[1]), ['check', 'check', 'check']);
  } finally {
    await f.done();
  }
});

test('character.importPackage install: replacing the current text-only character waits for no renderer', async () => {
  const f = fixture();
  try {
    const b = batch(f);
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : { last: '{}', status: 0, stderr: '' });
    f.picks = [[b.dir, b.x, b.notes]];
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    // A text-only character runs no renderer, so none is connected and none comes back after a restart.
    f.link.hello = null;
    const started = Date.now();
    await f.call('character.importPackage', { step: 'install', token, items: [{ index: 1, replace: true }] });
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
    assert.ok(!f.calls.some((c) => c.includes('avatar not back')), JSON.stringify(f.calls));
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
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
    f.picks = [[join(f.dir, 'dance.vmd')]];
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

test('character.renameMotion and removeMotion restart the renderer while holding the switch and answer once she is back', async () => {
  const f = fixture();
  try {
    f.tool = (_script, args) => ({ last: JSON.stringify({ id: 'm', title: args.find((a) => a.startsWith('--title='))?.slice(8) }), status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.renameMotion', 'si', 'm', '慢舞'), { ok: true, id: 'm', title: '慢舞' });
    assert.deepEqual(f.calls, ['tool held=true', 'restartAvatar held=true']);
    assert.notEqual(f.link.hello, null, 'the reply waits for her new hello');
    assert.deepEqual(await f.call('character.removeMotion', 'si', 'm'), { ok: true, id: 'm' });
    assert.deepEqual(f.calls.slice(2), ['tool held=true', 'restartAvatar held=true']);
    assert.notEqual(f.link.hello, null);
    f.tool = () => ({ last: '', status: 1, stderr: '{"reason": "unknown_action", "detail": "m"}\n' });
    assert.deepEqual(await f.call('character.removeMotion', 'si', 'm'), { ok: false, reason: 'unknown_action', detail: 'm' });
    assert.deepEqual(f.calls.slice(4), ['tool held=true'], 'a failure does not restart her');
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

/** A library of `ids` at `library/current.json`, `def` its default. */
function catalog(f: Fixture, ids: string[], def: string) {
  mkdirSync(LIBRARY(f), { recursive: true });
  writeFileSync(join(LIBRARY(f), 'current.json'), JSON.stringify({ schema: 'endfield-character-library/v1', default_character: def,
    characters: ids.map((id) => ({ id, definition: { file: `packages/${id}/1.0.0/character.json` } })) }));
}

const removed = (ids: string[]): ToolResult => ({ last: JSON.stringify({ revision: 'r', ids }), status: 0, stderr: '' });

const DAMAGED_DEFINITION = 'packages/si/1.0.0/character.json';
const DAMAGED_SELECTION = '0'.repeat(64);
const foundDamage = (present: boolean): ToolResult => ({
  last: JSON.stringify(present ? [{ id: 'si', definition: DAMAGED_DEFINITION, selection: DAMAGED_SELECTION }] : []), status: 0, stderr: '',
});

function healthyDefinition(f: Fixture, id: string) {
  const file = join(LIBRARY(f), 'packages', id, '1.0.0', 'character.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id, version: '1.0.0' }));
}

test('the shell loads a healthy sibling when the selected owned package is damaged, and allows an empty roster', async () => {
  const f = fixture();
  try {
    catalog(f, ['si', 'birch'], 'si');
    healthyDefinition(f, 'birch');
    const path = join(LIBRARY(f), 'current.json');
    for (const platform of ['mac', 'windows'] as const) {
      assert.deepEqual(readCatalog(path, platform), { characters: [{ id: 'birch', name: 'birch', renderEnabled: false }],
        defaultCharacterID: 'birch', damagedCharacters: ['si'], damagedDefault: 'si' });
    }
    catalog(f, ['si'], 'si');
    assert.deepEqual(readCatalog(path, 'mac'), { characters: [], defaultCharacterID: null, damagedCharacters: ['si'], damagedDefault: 'si' });
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    doc.characters[0].definition.file = 'packages/birch/1.0.0/character.json';
    writeFileSync(path, JSON.stringify(doc));
    assert.throws(() => readCatalog(path, 'mac'), /catalog_character_identity_mismatch/);
  } finally {
    await f.done();
  }
});

test('the routed damage removal confirms only the selected package and always retains personal data', async () => {
  const confirms: string[] = [], agentCalls: string[] = [];
  let allowed = false;
  const f = fixture({ confirm: async (message) => (confirms.push(message), allowed), agentd: agentdFake(agentCalls) });
  try {
    catalog(f, ['si', 'birch'], 'si');
    healthyDefinition(f, 'birch');
    f.tool = (_script, args) => args[0] === 'damage' ? foundDamage(true) : removed(['birch']);
    const list = await f.call('character.list') as { id: string; damaged?: boolean; active: boolean }[];
    assert.deepEqual(list.map(({ id, damaged, active }) => ({ id, damaged, active })), [
      { id: 'si', damaged: true, active: false }, { id: 'birch', damaged: undefined, active: false },
    ]);
    const request = { id: 'si', damaged: true };
    assert.deepEqual(await f.call('character.removePackage', request, true), err('bad_args', 'character.removePackage'));
    assert.equal((await f.call('character.removePackage', 'si', true) as { reason: string }).reason, 'invalid_package');
    assert.equal((await f.call('character.removePackage', { id: 'birch', damaged: true }) as { reason: string }).reason, 'invalid_package');
    assert.deepEqual(await f.call('character.removePackage', request), { ok: false, reason: 'cancelled' });
    assert.equal(f.tools.filter((call) => call[1] === 'remove').length, 0);
    permitted: {
      allowed = true;
      assert.deepEqual(await f.call('character.removePackage', request), { ok: true });
    }
    assert.deepEqual(f.tools.filter((call) => call[1] === 'remove'), [
      ['character_tool.py', 'remove', 'si', '--library', LIBRARY(f), '--damaged-selection', DAMAGED_SELECTION],
    ]);
    assert.equal(confirms.length, 2);
    assert.match(confirms[0]!, /移除损坏的角色包 si.*\n只移除这个角色包，保留记忆、状态和会话/);
    assert.deepEqual(agentCalls, []);
  } finally {
    await f.done();
  }
});

test('a stale damaged entry is rejected before confirmation or when the library reports a repair during confirmation', async () => {
  for (const beforeConfirm of [true, false]) {
    let confirms = 0, damaged = true;
    const f = fixture({ confirm: async () => { confirms += 1; damaged = false; return true; } });
    try {
      catalog(f, ['si'], 'si');
      f.tool = (_script, args) => {
        if (args[0] === 'damage') return foundDamage(damaged);
        assert.equal(damaged, false);
        return { last: '', status: 2, stderr: 'invalid_package: the selected package is no longer damaged\n' };
      };
      const list = await f.call('character.list') as { damaged?: boolean }[];
      assert.equal(list[0]?.damaged, true);
      if (beforeConfirm) damaged = false;
      const reply = await f.call('character.removePackage', { id: 'si', damaged: true }) as { reason: string };
      assert.equal(reply.reason, 'invalid_package');
      assert.equal(confirms, beforeConfirm ? 0 : 1);
      assert.equal(f.tools.filter((call) => call[1] === 'remove').length, beforeConfirm ? 0 : 1);
      assert.equal(f.rosters, 0);
    } finally {
      await f.done();
    }
  }
});

test('a failed damage scan still lists the healthy roles and lists an unreadable one as damaged', async () => {
  const f = fixture();
  try {
    catalog(f, ['si', 'birch'], 'si');
    healthyDefinition(f, 'birch');
    f.tool = () => ({ last: '', status: 1, stderr: 'Traceback: boom\n' });
    const list = await f.call('character.list') as { id: string; damaged?: boolean }[];
    assert.ok(Array.isArray(list), JSON.stringify(list));
    assert.deepEqual(list.map(({ id, damaged }) => ({ id, damaged })), [{ id: 'si', damaged: true }, { id: 'birch', damaged: undefined }]);
    assert.ok(f.calls.some((call) => call.startsWith('log character damage scan failed')), JSON.stringify(f.calls));
  } finally {
    await f.done();
  }
});

test('character.removePackage of another character runs character_tool remove while holding the switch, refreshes the roster and the preview', async () => {
  let previews = 0;
  const f = fixture({ preview: { packagesChanged: () => { previews += 1; } } as unknown as PreviewHost });
  try {
    catalog(f, ['aster', 'si'], 'si');
    f.tool = () => removed(['si']);
    assert.deepEqual(await f.call('character.removePackage', 'aster'), { ok: true });
    assert.deepEqual(f.tools, [['character_tool.py', 'remove', 'aster', '--library', LIBRARY(f)]]);
    assert.deepEqual(f.calls, ['tool held=true']);
    assert.equal(f.rosters, 1);
    assert.equal(previews, 1);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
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

test('character.removePackage of the last character restarts agentd and the renderer on the empty library', async () => {
  let reads = 0;
  const f = fixture({ agentd: { json: async () => {
    reads++;
    return { status: 200, body: { character: 'si' } };
  } } as unknown as OpsContext['agentd'] });
  try {
    catalog(f, ['si'], 'si');
    f.tool = () => removed([]);
    assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
    assert.deepEqual(f.calls, ['tool held=true', 'log last character removed: restarting children', 'restart held=true', 'restartAvatar held=true']);
    assert.equal(reads, 0);
    assert.equal(f.rosters, 1);
  } finally {
    await f.done();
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
    f.tool = (_script, args) => removed(args[1] === 'si' ? ['aster'] : []);
    const first = f.call('character.removePackage', 'si');
    await reading.promise;
    const second = f.call('character.removePackage', 'aster');
    const third = f.call('character.switchTo', 'aster');
    f.picks = ['/package.endfield-character'];
    const fourth = f.call('character.importPackage');
    await new Promise((resolve) => setImmediate(resolve));
    const heldWhileReading = f.switcher.held;
    reply.resolve();
    const [removedFirst, competingRemove, competingSwitch, competingImport] = await Promise.all([first, second, third, fourth]);
    assert.equal(heldWhileReading, true);
    assert.equal(reads, 1);
    assert.deepEqual(removedFirst, { ok: true });
    assert.deepEqual(competingRemove, { ok: false, reason: '角色正在切换，或另一个导入还没完成' });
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

test('character.removePackage reconciles a nonempty commit when the formerly sole active role is removed', async () => {
  for (const shellCurrent of ['si', null]) {
    let reads = 0;
    const f = fixture({ agentd: { json: async () => {
      reads++;
      return { status: 200, body: { character: 'si' } };
    } } as unknown as OpsContext['agentd'] });
    try {
      f.switcher.current = shellCurrent;
      f.switcher.emptied = () => {
        f.calls.push('emptied');
        f.switcher.current = null;
      };
      catalog(f, ['si'], 'si');
      f.tool = () => removed(['aster']);
      assert.deepEqual(await f.call('character.removePackage', 'si'), { ok: true });
      assert.equal(f.switcher.current, null);
      assert.equal(reads, shellCurrent === null ? 1 : 0);
      assert.deepEqual(f.calls.filter((call) => call === 'emptied' || call.startsWith('restart')),
        ['emptied', 'restart held=true', 'restartAvatar held=true']);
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

test('character.removePackage releases ownership and refreshes the committed roster when the successful tool reply has no valid roster', async () => {
  let previews = 0;
  const f = fixture({ preview: { packagesChanged: () => { previews += 1; } } as unknown as PreviewHost });
  try {
    catalog(f, ['si'], 'si');
    f.tool = () => ({ last: '{}', status: 0, stderr: '' });
    assert.deepEqual(await f.call('character.removePackage', 'si'),
      { ok: false, reason: 'internal_error', detail: '角色工具未返回有效的卸载名册' });
    assert.deepEqual(f.calls.filter((call) => !call.startsWith('log ')), ['tool held=true']);
    assert.equal(f.rosters, 1);
    assert.equal(previews, 1);
    assert.equal(f.switcher.held, false);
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
      { ok: false, reason: '角色正在切换，或另一个导入还没完成' });
    return { ok: true };
  } });
  try {
    catalog(f, ['si'], 'si');
    const b = batch(f);
    b.listed[1]!.relation = 'damaged';
    f.tool = (_script, args) => args[0] === 'check' ? b.check(args) : removed(['si']);
    f.picks = [[b.dir, b.x, b.notes]];
    const result = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const install = await f.call('character.importPackage', { step: 'install', token: result.token, items: [{ index: 1, replace: true }] }) as {
      ok: boolean; results: { id: string; outcome: string }[];
    };
    assert.equal(install.ok, true);
    assert.equal(install.results.find((r) => r.id === 'si')?.outcome, 'installed');
    assert.ok(hold);
    const writes = f.tools.filter((call) => call[1] !== 'check');
    assert.deepEqual(writes, [['character_tool.py', 'install', b.sources[1], '--library', LIBRARY(f),
      '--validate-with', 'host-bin', '--confirmation', b.confirmation(b.listed[1]!), '--replace', '--repair']]);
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

test('character.removePackage records cleanup with the package removal and reports completion before any restart', async () => {
  const calls: string[] = [];
  const f = fixture({ agentd: agentdFake(calls) });
  try {
    catalog(f, ['aster', 'si'], 'si');
    f.tool = () => (calls.push('tool'), removed(['si']));
    const r = await f.call('character.removePackage', 'aster', true) as { ok: boolean; cleanup: { intent: string } };
    const { intent } = r.cleanup;
    assert.deepEqual(r, { ok: true, cleanup: { id: 'aster', intent, stage: 'complete' } });
    assert.deepEqual(f.tools[0]?.slice(-3), ['--cleanup', tmpdir(), intent]);
    assert.deepEqual(calls, ['tool', `DELETE /memory?scope=uninstalled_character&character=aster&intent=${intent}`]);
    calls.length = 0;
    assert.deepEqual(await f.call('character.removePackage', 'aster', false), { ok: true });
    assert.deepEqual(calls, ['tool']);
    calls.length = 0;
    catalog(f, ['si'], 'si');
    f.tool = () => (calls.push('tool'), removed([]));
    f.calls.length = 0;
    await f.call('character.removePackage', 'si', true);
    assert.match(calls[1]!, /^DELETE \/memory\?scope=uninstalled_character&character=si&intent=/);
    assert.ok(f.calls.includes('restart held=true'));
  } finally {
    await f.done();
  }
});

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

test('character.removePackage: bad_args for a bad id, busy while switching, character_tool\'s reason, no library', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    assert.deepEqual(await f.call('character.removePackage', 42), err('bad_args', 'character.removePackage'));
    f.switcher.busy = true;
    assert.deepEqual(await f.call('character.removePackage', 'aster'), { ok: false, reason: '角色正在切换，或另一个导入还没完成' });
    f.switcher.busy = false;
    f.tool = () => ({ last: '', status: 2, stderr: 'unknown_character: aster\n' });
    assert.deepEqual(await f.call('character.removePackage', 'aster'), { ok: false, reason: 'unknown_character', detail: 'aster' });
    assert.equal(f.rosters, 0);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
  const none = fixture({ catalog: false });
  try {
    assert.deepEqual(await none.call('character.removePackage', 'si'), { ok: false, reason: '没有配置角色目录' });
  } finally {
    await none.done();
  }
});

/** `id`'s package at version 1.0.0 under the fixture's library, as `catalog` names it. */
function packageDir(f: Fixture, id: string): string {
  const dir = join(LIBRARY(f), 'packages', id, '1.0.0');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'character.json'), JSON.stringify({ id, version: '1.0.0', display: { name: { 'zh-Hans': id } } }));
  return dir;
}

test('character.exportPackage asks where to save, exports beside it under another name, then moves it over the chosen file', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    const pkg = packageDir(f, 'aster');
    const out = join(f.dir, 'out');
    writeFileSync(`${out}.endfield-character`, 'old');
    f.tool = (_script, args) => (writeFileSync(args[3]!, 'zip'), { last: JSON.stringify({ file: args[3], stripped_appearances: ['mod_1'] }), status: 0, stderr: '' });
    f.picks = [out];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: true, file: `${out}.endfield-character`, stripped: 1 });
    assert.deepEqual(f.asked, [{ title: '导出角色包', name: 'aster-1.0.0.endfield-character' }]);
    const [[script, command, source, flag, partial]] = f.tools as [string[]];
    assert.deepEqual([script, command, source, flag], ['character_tool.py', 'export', realpathSync(pkg), '--output']);
    assert.equal(dirname(partial!), f.dir);
    assert.ok(partial!.endsWith('.endfield-character'));
    assert.equal(readFileSync(`${out}.endfield-character`, 'utf8'), 'zip');
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith('.')), []);
    assert.deepEqual(f.calls, ['pick held=false', 'tool held=true']);
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

test('character.exportPackage: cancelled runs nothing; a failed export keeps the chosen file and leaves no partial one; unknown id', async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    packageDir(f, 'aster');
    f.picks = [null];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: false, reason: 'cancelled' });
    assert.deepEqual(f.tools, []);
    const out = join(f.dir, 'kept.endfield-character');
    writeFileSync(out, 'old');
    f.tool = (_script, args) => (writeFileSync(args[3]!, 'half'), { last: '', status: 2, stderr: 'definition_sha_mismatch: character.json\n' });
    f.picks = [out];
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: false, reason: 'definition_sha_mismatch', detail: 'character.json' });
    assert.equal(readFileSync(out, 'utf8'), 'old');
    assert.deepEqual(readdirSync(f.dir).filter((n) => n.startsWith('.')), []);
    assert.deepEqual(await f.call('character.exportPackage', 'birch'), { ok: false, reason: 'unknown_character', detail: 'birch' });
    assert.deepEqual(await f.call('character.exportPackage', 7), err('bad_args', 'character.exportPackage'));
  } finally {
    await f.done();
  }
});

test('character.exportPackage keeps the original failure and releases the switch when temporary cleanup fails',
  { skip: process.platform === 'win32' ? 'Windows renames a directory over a file, so the rename does not fail' : false }, async () => {
  const f = fixture();
  try {
    catalog(f, ['aster', 'si'], 'si');
    packageDir(f, 'aster');
    const out = join(f.dir, 'kept.endfield-character');
    writeFileSync(out, 'old');
    f.picks = [out, out];
    // A directory at the temporary path makes both rename over the chosen file and nonrecursive cleanup fail.
    f.tool = (_script, args) => {
      mkdirSync(args[3]!);
      return { last: '{}', status: 0, stderr: '' };
    };
    const failed = await f.call('character.exportPackage', 'aster') as { error: { code: string; detail: string } };
    assert.equal(f.switcher.held, false);
    assert.equal(failed.error.code, 'failed');
    assert.match(failed.error.detail, /rename/);
    assert.equal(readFileSync(out, 'utf8'), 'old');
    assert.ok(f.calls.some((line) => line.startsWith('log character export temporary package cleanup failed')));

    f.tool = (_script, args) => {
      writeFileSync(args[3]!, 'new');
      return { last: '{}', status: 0, stderr: '' };
    };
    assert.deepEqual(await f.call('character.exportPackage', 'aster'), { ok: true, file: out, stripped: 0 });
    assert.equal(readFileSync(out, 'utf8'), 'new');
    assert.equal(f.switcher.held, false);
  } finally {
    await f.done();
  }
});

const SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
const catalogFile = (f: Fixture) => join(LIBRARY(f), 'current.json');

/** Writes the library catalog listing `ids`, each definition's sha256 that of its file unless `sha256` names another. */
function publishFixture(f: Fixture, ids: string[], sha256: Record<string, string> = {}) {
  const characters = ids.map((id) => {
    const file = `packages/${id}/1.0.0/character.json`;
    packageDir(f, id);
    const bytes = readFileSync(join(LIBRARY(f), file));
    return { id, definition: { file, sha256: sha256[id] ?? createHash('sha256').update(bytes).digest('hex'), byte_count: bytes.length } };
  });
  mkdirSync(LIBRARY(f), { recursive: true });
  writeFileSync(catalogFile(f), JSON.stringify({ schema: 'endfield-character-library/v1', characters }));
  return characters;
}

function failedToolReply(status = 2): ToolResult {
  return { status, stderr: 'invalid_package: OSError: [Errno 5] catalog directory sync failed\n', last: '' };
}

/** character_tool `check` of `source`: the package `id` whose definition has `sha256`. */
function checkedReply(source: string, id: string, sha256: string): ToolResult {
  return { status: 0, stderr: '', last: JSON.stringify([{ source, id, name: id, incoming_version: '1.0.0', installed_version: '1.0.0',
    relation: 'same', confirmation: `${sha256}.${'0'.repeat(64)}` }]) };
}

function publicationFixture(agentd?: OpsContext['agentd']) {
  let previews = 0;
  const f = fixture({ agentd, preview: { packagesChanged: () => { previews++; } } as unknown as PreviewHost });
  const changes = () => [f.rosters, previews, f.calls.filter((call) => call.startsWith('restart')).length, f.switcher.held];
  return { f, changes };
}

for (const mixed of [false, true]) {
  test(`D36 batch import refreshes sync-unconfirmed visibility ${mixed ? 'alongside a confirmed success' : 'without a confirmed success'}`, async () => {
    const { f, changes } = publicationFixture();
    try {
      f.switcher.current = null;
      publishFixture(f, []);
      const b = batch(f);
      Object.assign(b.listed[1]!, { relation: 'new', installed_version: null });
      b.listed.splice(mixed ? 2 : 1);
      const aster = { aster: b.confirmation(b.listed[0]!).split('.')[0]! };
      f.picks = [[b.dir, b.x, b.notes]];
      f.tool = (_script, args) => {
        if (args[0] === 'check') return b.check(args);
        if (args[1] === b.sources[0]) {
          publishFixture(f, ['aster'], aster);
          return failedToolReply();
        }
        assert.equal(args[1], b.sources[1]);
        publishFixture(f, ['aster', 'si'], aster);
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

test('D36 mixed import cannot generically restart on an unconfirmed default when the active replacement succeeded', async () => {
  const { f, changes } = publicationFixture();
  try {
    publishFixture(f, ['aster', 'si']);
    const b = batch(f);
    Object.assign(b.listed[0]!, { relation: 'newer', installed_version: '0.9.0' });
    b.listed.splice(2);
    const aster = { aster: b.confirmation(b.listed[0]!).split('.')[0]! };
    f.picks = [[b.dir, b.x, b.notes]];
    f.tool = (_script, args) => {
      if (args[0] === 'check') return b.check(args);
      if (args[1] === b.sources[0]) {
        publishFixture(f, ['aster', 'si'], aster);
        return failedToolReply();
      }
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

test('D36 batch import keeps the tool failure when the catalog row did not change', async () => {
  const { f, changes } = publicationFixture();
  try {
    const b = batch(f);
    Object.assign(b.listed[0]!, { relation: 'damaged', installed_version: '1.0.0' });
    b.listed.splice(1);
    // A damaged package can keep the incoming definition's digest; only its other files are broken.
    publishFixture(f, ['aster'], { aster: b.confirmation(b.listed[0]!).split('.')[0]! });
    f.picks = [[b.dir, b.x, b.notes]];
    f.tool = (_script, args) => (args[0] === 'check' ? b.check(args) : failedToolReply());
    const { token } = await f.call('character.importPackage', { step: 'check', folder: false }) as { token: string };
    const reply = await f.call('character.importPackage', { step: 'install', token, items: [{ index: 0, replace: true }] }) as {
      ok: boolean; results: { id: string; outcome: string; reason?: string }[];
    };
    assert.deepEqual(reply.results.map((item) => [item.id, item.outcome, item.reason]), [['aster', 'failed', 'invalid_package']]);
    assert.deepEqual(changes(), [0, 0, 0, false]);
  } finally {
    await f.done();
  }
});

test('D36 onboarding import refreshes the visible role and reports sync-unconfirmed without enabling it', async () => {
  const { f, changes } = publicationFixture();
  try {
    f.switcher.current = null;
    publishFixture(f, []);
    const picked = join(f.dir, 'first.endfield-character');
    f.picks = [picked];
    let sha256 = '';
    f.tool = (_script, args) => {
      if (args[0] === 'check') return checkedReply(picked, 'si', sha256);
      sha256 = publishFixture(f, ['si'])[0]!.definition.sha256;
      return failedToolReply();
    };
    const reply = await f.call('character.importPackage') as { ok: boolean; reason: string };
    assert.equal(reply.ok, false);
    assert.equal(reply.reason, SYNC_UNCONFIRMED);
    assert.deepEqual(f.tools.at(-1), ['character_tool.py', 'check', picked, '--library', LIBRARY(f)]);
    assert.deepEqual(changes(), [1, 1, 0, false]);
  } finally {
    await f.done();
  }
});

for (const damaged of [false, true]) {
  test(`D36 ${damaged ? 'confirmed damaged' : 'forgetting'} removal refreshes sync-unconfirmed visibility without success side effects`, async () => {
    const cleanup: string[] = [];
    const { f, changes } = publicationFixture(agentdFake(cleanup));
    try {
      publishFixture(f, ['si']);
      let emptied = 0;
      f.switcher.emptied = () => { emptied++; };
      f.tool = (_script, args) => {
        if (args[0] === 'damage') return foundDamage(true);
        assert.ok(args.includes(damaged ? '--damaged-selection' : '--cleanup'));
        publishFixture(f, []);
        return failedToolReply();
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

test('D36 removal declines to attribute an unreadable or still-listed catalog and a signalled tool', async (t) => {
  for (const outcome of ['unreadable', 'still listed', 'signal']) {
    await t.test(outcome, async () => {
      const cleanup: string[] = [];
      const { f, changes } = publicationFixture(agentdFake(cleanup));
      try {
        publishFixture(f, ['si']);
        f.tool = () => {
          if (outcome !== 'still listed') publishFixture(f, []);
          if (outcome === 'unreadable') writeFileSync(catalogFile(f), '{');
          return outcome === 'signal' ? { ...failedToolReply(-1), stderr: '' } : failedToolReply();
        };
        const reply = await f.call('character.removePackage', 'si', true) as { ok: boolean; reason: string; cleanup?: unknown };
        assert.equal(reply.ok, false);
        assert.equal(reply.reason, outcome === 'signal' ? 'internal_error' : 'invalid_package');
        assert.equal(reply.cleanup, undefined);
        assert.deepEqual(cleanup, []);
        assert.deepEqual(changes(), [0, 0, 0, false]);
      } finally {
        await f.done();
      }
    });
  }
});

test('D36 onboarding import requires the picked package\'s definition in the catalog', async () => {
  const { f, changes } = publicationFixture();
  try {
    const picked = join(f.dir, 'first.endfield-character');
    f.picks = [picked];
    f.tool = (_script, args) => {
      if (args[0] === 'check') return checkedReply(picked, 'si', 'b'.repeat(64));
      publishFixture(f, ['si']);
      return failedToolReply();
    };
    const reply = await f.call('character.importPackage') as { ok: boolean; reason: string };
    assert.equal(reply.ok, false);
    assert.equal(reply.reason, 'invalid_package');
    assert.deepEqual(changes(), [0, 0, 0, false]);
  } finally {
    await f.done();
  }
});
