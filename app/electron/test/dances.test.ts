// The songs' cache as the shell reads it, over a fake dance_tool.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mmdEntries, MotionFailureError } from '../src/common/character.ts';
import type { ImportProgress } from '../src/common/import-state.ts';
import { PageSession } from '../src/common/page.ts';
import { Dances } from '../src/main/dances.ts';
import { runAgentdTool } from '../src/main/ops/tools.ts';
import { settingsOps } from '../src/main/ops/settings.ts';
import { PreviewController, type PreviewView } from '../src/main/preview/controller.ts';
import type { PreviewSelection } from '../src/main/preview/session.ts';
import { writeLibrary } from './character-library.ts';
import { opsContext } from './ops-context.ts';
import { settle } from './wait.ts';

interface Run { args: string[]; signal: AbortSignal; progress: ((p: ImportProgress) => void) | undefined; made(folder: string): void; says(answer: object): void; fail(): void }

function over(name: string, body: (f: { library: string; dances: Dances; runs: Run[]; logs: string[]; waited: () => unknown; changes: () => number }) => Promise<void>): void {
  test(name, async () => {
    const library = mkdtempSync(join(tmpdir(), 'dances-')), runs: Run[] = [];
    const catalog = writeLibrary(library, [{ id: 'si' }]);
    mkdirSync(join(library, 'packages', 'si'), { recursive: true });
    writeFileSync(join(library, 'packages', 'si', '1.0.0.acchar'), '');
    const logs: string[] = [];
    let changes = 0;
    const dances = new Dances({ config: { path: join(library, 'config.json') }, catalog,
      limitBytes: () => 7e9, playing: () => ['mmd_on', 'wave'], log: (line) => logs.push(line), onChange: () => { changes += 1; },
      runTool: (_script, args, progress, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ status: -1, last: '', stderr: '' }));
        runs.push({ args, signal, progress, made: (folder) => resolve({ status: 0, last: JSON.stringify({ ok: true, folder }), stderr: '' }),
          says: (answer) => resolve({ status: 0, last: JSON.stringify({ ok: true, ...answer }), stderr: '' }),
          fail: () => resolve({ status: 2, last: '', stderr: '{"reason": "bad_vmd", "detail": ""}' }) });
      }) });
    let waited: unknown = null;
    dances.events.subscribe((e) => { waited = JSON.parse(e.data as string); });
    try {
      await body({ library, dances, runs, logs, waited: () => waited, changes: () => changes });
    } finally {
      rmSync(library, { recursive: true, force: true });
    }
  });
}
const patience = () => new AbortController();

over('a song made for her package plays at once and counts as played now; one made for her package before it is made again', async ({ library, dances, runs }) => {
  const file = join(library, 'packages', 'si', '1.0.0.acchar'), song = join(library, 'mmd-library', 'cache', 'mmd_1');
  // A package 100 ns short of a millisecond: read the folder name the actual writer gives it.
  const name = execFileSync(process.env.AGENTD_PYTHON ?? 'python3', ['-IB', '-c', `
import os, sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
from dance_tool import bake_name
path = Path(sys.argv[2])
os.utime(path, ns=(0, 1_750_000_000_123_999_900))
print(bake_name(SimpleNamespace(id="si", path=path)))
`, join(import.meta.dirname, '../../../agent/agentd'), file], { encoding: 'utf8' }).trim();
  const folder = join(song, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'dance.json'), '{}');
  utimesSync(song, 1000, 1000);
  assert.equal(dances.folder('si', 'mmd_1', patience().signal), folder);
  assert.ok(Date.now() - statSync(song).mtimeMs < 60_000);
  assert.equal(runs.length, 0);
  utimesSync(file, 2000, 2000);
  const made = dances.folder('si', 'mmd_1', patience().signal);
  assert.ok(runs[0]!.args.includes('--limit=7000000000') && runs[0]!.args.includes('--keep=mmd_on') && !runs[0]!.args.includes('--keep=wave'));
  runs[0]!.made('/new');
  assert.equal(await made, '/new');
});

over('the dance she plays is told with its lyrics while they are chosen to show, again after each change', async ({ library, dances, runs, logs, changes }) => {
  const lines = [{ from: 1, to: null, rows: [{ text: 'あ' }] }];
  mkdirSync(join(library, 'mmd-library', 'sources'), { recursive: true });
  writeFileSync(join(library, 'mmd-library', 'sources', 'a.json'), JSON.stringify(lines));
  const lyrics = { file: 'a.json', name: 'a.lrc', offset_s: 0.5, shown: true };
  const told = async (own: object) => {
    dances.changed();
    const answer = dances.told('mmd_1');
    runs.at(-1)!.says({ entries: [{ id: 'mmd_1', title: '甲', bgm: { offset_s: -2 }, lyrics, ...own }] });
    return answer;
  };
  assert.deepEqual(await told({}), { title: '甲', musicS: -2, lyrics: { lines, offsetS: 0.5 } });
  assert.deepEqual(await told({ bgm: null, lyrics: { ...lyrics, offset_s: null } }), { title: '甲', musicS: 0, lyrics: { lines, offsetS: 0 } });
  assert.deepEqual(await told({ lyrics: { ...lyrics, file: 'b.ass', fonts: ['c.ttf'] } }), { title: '甲', musicS: -2, lyrics: { script: 'b.ass', fonts: ['c.ttf'], offsetS: 0.5 } });
  assert.deepEqual(await told({ lyrics: { ...lyrics, shown: false } }), { title: '甲', musicS: -2, lyrics: null });
  assert.deepEqual(await told({ lyrics: null, id: 'mmd_2' }), { title: 'mmd_1', musicS: 0, lyrics: null });
  assert.deepEqual(await told({ lyrics: { ...lyrics, file: 'gone.json' } }), { title: '甲', musicS: -2, lyrics: null });
  assert.equal(logs.length, 1);
  assert.equal(changes(), 6);
});

test('a song the tool names as damaged is in the log, and the others are listed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dances-')), logs: string[] = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'dance_tool.mjs'), `console.error('mmd-library: the motion of mmd_cut cannot be read');
    console.log('{"ok":true,"entries":[{"id":"mmd_whole"}]}');`);
  const dances = new Dances({ config: { path: join(dir, 'config.json') }, catalog: join(dir, 'current.json'),
    limitBytes: () => 0, playing: () => [], onChange: () => {}, log: (line) => logs.push(line),
    runTool: (script, args, progress, signal) => runAgentdTool(process.execPath, [], dir, script.replace('.py', '.mjs'), args, progress, signal) });
  assert.deepEqual((await dances.list()).entries, [{ id: 'mmd_whole' }]);
  assert.deepEqual(logs, ['dance_tool list warning: mmd-library: the motion of mmd_cut cannot be read']);
  writeFileSync(join(dir, 'dance_tool.mjs'), "console.log('null')");
  dances.changed();
  await assert.rejects(dances.list(), (e) => e instanceof MotionFailureError && e.failure.detail === 'dance_tool printed no result: null');
});

test('the page is told of each dance whether its own camera is used, how its feet are set and when it was imported', () => {
  const entry = { id: 'mmd_1', title: '甲', duration_s: 1, bgm: null, vocal: null, stage: null, lyrics: null, has_camera: true, use_camera: false, ik_off: true, foot_ik: 'off', trim: [2, 9.5], face_weight: 0.5, marks: [{ t: 3, name: '副歌' }],
    created_at: '2026-12-29T00:00:00+00:00', has_face: false, project: null, role: null, failed: {} };
  assert.deepEqual(mmdEntries({ entries: [entry] }), [{ id: 'mmd_1', title: '甲', durationS: 1, bgm: null, vocal: null, stage: null, lyrics: null, hasCamera: true, useCamera: false, ikOff: true,
    footIk: 'off', trim: { from: 2, to: 9.5 }, faceWeight: 0.5, marks: [{ t: 3, name: '副歌' }], importedAt: Date.UTC(2026, 11, 29), hasFace: false, project: null, role: null, failed: {} }]);
});

over('all who wait for a song share its one bake, which ends once each gave up; one made ahead goes on', async ({ dances, runs, waited }) => {
  const play = patience(), page = patience();
  void Promise.resolve(dances.folder('si', 'mmd_1', play.signal)).catch(() => {});
  void Promise.resolve(dances.folder('si', 'mmd_1', page.signal)).catch(() => {});
  runs[0]!.progress!({ stage: 'retarget', fraction: 0.5 });
  assert.deepEqual([runs.length, waited()], [1, [{ id: 'mmd_1', fraction: 0.5 }]]);
  play.abort();
  assert.equal(runs[0]!.signal.aborted, false);
  page.abort();
  assert.deepEqual([runs[0]!.signal.aborted, waited()], [true, []]);
  await settle();

  dances.ahead('si', 'mmd_2');
  assert.deepEqual([runs[1]!.args.includes('--ahead'), waited()], [true, []]);
  const early = patience();
  void dances.folder('si', 'mmd_2', early.signal);
  early.abort();
  assert.deepEqual([runs.length, runs[1]!.signal.aborted], [2, false]);
});

over('new songs are made one after another for whoever is on, past one that fails, until Dance is off', async ({ dances, runs, logs }) => {
  let her: string | null = 'si';
  const actions = () => runs.map((r) => r.args.find((a) => a.startsWith('--action='))!.slice(9));
  const all = dances.imported(() => her, ['mmd_1', 'mmd_2', 'mmd_3', 'mmd_4']);
  await settle();
  assert.deepEqual([actions(), runs[0]!.args.includes('--ahead')], [['mmd_1'], true]);
  runs[0]!.made('/1');
  await settle();
  runs[1]!.fail();
  await settle();
  assert.deepEqual([actions(), logs.length], [['mmd_1', 'mmd_2', 'mmd_3'], 1]);
  dances.stop();
  await all;
  assert.equal(runs.length, 3);
  her = null;
  await dances.imported(() => her, ['mmd_4']);
  assert.equal(runs.length, 3);
});

over('while she is hidden no song is made ahead, and one somebody waits for goes on; new songs are made once she is back', async ({ dances, runs, logs, changes }) => {
  let her: string | null = 'si';
  const actions = () => runs.map((r) => r.args.find((a) => a.startsWith('--action='))!.slice(9));
  void dances.imported(() => her, ['mmd_1', 'mmd_2']);
  void dances.folder('si', 'mmd_3', patience().signal);
  await settle();
  her = null;
  dances.hidden();
  await settle();
  await dances.imported(() => her, ['mmd_4']);
  assert.deepEqual([actions(), runs.map((r) => r.signal.aborted), logs], [['mmd_1', 'mmd_3'], [true, false], []]);
  assert.equal(changes(), 0, 'the songs are as they were: nothing reads them again');
  her = 'si';
  void dances.resume();
  await settle();
  runs[2]!.made('/1');
  await settle();
  // Gone and back before the song being made has ended.
  dances.hidden();
  void dances.resume();
  await settle();
  runs[4]!.made('/2');
  await settle();
  assert.deepEqual([actions().slice(2), logs], [['mmd_1', 'mmd_2', 'mmd_2', 'mmd_4'], []]);
});

over('turning Dance off cancels the next song and the timeline read without logging a bake failure', async ({ library, dances, runs, logs }) => {
  dances.ahead('si', 'mmd_next');
  const reading = assert.rejects(dances.detail('si', 'mmd_1'), { code: 'plugin_off' });
  runs[1]!.made('/song');
  await settle();
  const ctx = opsContext(library, { dances });
  await settingsOps(ctx)['settings.save']!([{ 'plugins.dance': false }], new PageSession(() => {}));
  assert.ok(runs[0]!.signal.aborted && runs[2]!.signal.aborted);
  await reading;
  assert.deepEqual(logs, []);
});

over('the page only prepares the selected song while Dance is on and keeps the ordinary preview', async ({ library, dances, runs }) => {
  const loads: PreviewSelection[] = [];
  const view = { place: () => {}, load: async (s: PreviewSelection) => { loads.push(s); return true; }, hide: () => {}, onReload: () => {}, progress: null, position: null } as unknown as PreviewView;
  const page = new PreviewController({ view, avatar: () => ({ character: 'si', appearance: null }), modSettings: () => ({}), look: () => ({}),
    library: async () => ({ package: '/si', overlay: null, character: 'si', clips: [] }), dance: (c, id, signal) => dances.folder(c, id, signal) });
  const rect = { x: 0, y: 0, w: 10, h: 10 };
  const first = page.show(rect, 'mmd_1', false, 0, true);
  await settle();
  const second = page.show(rect, 'mmd_2', false, 0, true);
  await settle();
  assert.deepEqual(runs.map((r) => r.signal.aborted), [true, false]);
  runs[1]!.made('/cache/mmd_2');
  assert.deepEqual([await first, await second], [true, true]);
  assert.deepEqual(loads.map((s) => s.dance), [{ id: 'mmd_2', folder: '/cache/mmd_2' }]);

  // The switch changes while the page is waiting for the character's library.
  const late = assert.rejects(page.show(rect, 'mmd_3', false, 0, true), { code: 'plugin_off' });
  writeFileSync(join(library, 'config.json'), '{"plugins":{"dance":false}}');
  await settle();
  assert.equal(runs.length, 2, 'no new bake started');
  await late;
  assert.equal(await page.show(rect, null, false, 0), true);
  assert.equal(loads.at(-1)?.dance, undefined);
});
