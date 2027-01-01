// The fake bridge's imported motions: per-character imports, the shared MMD library (`mmd.*`), their `avatar.actions()` rows
// the library's bake after a switch, and the progress of a running import.
import { addGenerated } from '../../mock/motionGraph';
import { hashQuery } from '../../ui/pageQuery';
import type { AvatarAction, AgenticComplexBridge, ImportedMotion, MmdEntry } from '../protocol';
import { IMPORT_IDLE, type ImportStage, type ImportState, type LyricLine, type MmdScan, type MmdSong } from '../../../../protocol/ui-bridge/motion.mts';

const ROOT = '/tmp/agentic-complex-mmd-scan/scan';

/** A two-dancer project as motion_tool mmd-scan sorts it: two bodies placed 19 frames before the song, a camera, the music. */
const sampleSong = (): MmdSong => ({
  title: 'サンプルダンス',
  bodies: [
    { path: `${ROOT}/サンプルダンス_SampleDancerA_v1.1[f-19].vmd`, name: 'サンプルダンス_SampleDancerA_v1.1[f-19].vmd', label: 'SampleDancerA',
      model: 'サンプルモデルA ver1.20', durationS: 223.33, placeFrame: -19, hasMorph: true },
    { path: `${ROOT}/サンプルダンス_SampleDancerB_v1.1[f-19].vmd`, name: 'サンプルダンス_SampleDancerB_v1.1[f-19].vmd', label: 'SampleDancerB',
      model: 'サンプルモデルB ver1.10', durationS: 220.4, placeFrame: -19, hasMorph: true },
  ],
  faces: [],
  cameras: [{ path: `${ROOT}/camera_v1.0.vmd`, name: 'camera_v1.0.vmd', durationS: 223, placeFrame: null }],
  stages: [{ path: `${ROOT}/サンプルステージ.pmx`, model: 'サンプルステージ.pmx', name: 'サンプルステージ.pmx' }],
  audio: ['サンプルダンス_inst.wav', 'サンプルダンス_vocal.wav'].map((name) => ({ path: `${ROOT}/${name}`, name })),
  lyrics: [{ path: `${ROOT}/サンプルダンス.lrc`, name: 'サンプルダンス.lrc' }],
  suggested: { body: 0, media: [0, 1].map(() => ({ face: null, camera: 0, stage: 0, audio: 0, vocal: 1, lyrics: 0, bgmStartS: -0.633 })) },
});

/** A folder of `n` songs, each a file or two; the second one's body is too long. */
const sampleSongs = (n: number): MmdSong[] => Array.from({ length: n }, (_, i) => (i === 0 ? sampleSong() : {
  title: `サンプルソング ${i + 1}`,
  bodies: [{ path: `${ROOT}/${i}/dance.vmd`, name: 'dance.vmd', label: 'dance', model: 'サンプルモデルA ver1.20', durationS: i === 1 ? 400 : 180 + i, placeFrame: null, hasMorph: i % 3 === 0 }],
  faces: [],
  cameras: i % 2 === 0 ? [{ path: `${ROOT}/${i}/camera.vmd`, name: 'camera.vmd', durationS: 180 + i, placeFrame: null }] : [],
  stages: [],
  lyrics: [],
  audio: i % 4 === 3 ? [] : [{ path: `${ROOT}/${i}/song.mp3`, name: 'song.mp3' }],
  suggested: { body: 0, media: [{ face: null, camera: i % 2 === 0 ? 0 : null, stage: null, audio: i % 4 === 3 ? null : 0, vocal: null, lyrics: null, bgmStartS: null }] },
}));

/** A line every 4 s, sung over 3 of them, with its translation. */
export const SONG: LyricLine[] = Array.from({ length: 50 }, (_, i) => {
  const from = i * 4, words = i % 2 === 0 ? ['光', 'の', '中', 'で', '踊り', '続ける'] : ['こ', 'の', '手', 'を', '離さ', 'ない', 'で'];
  return { from, to: from + 4, rows: [{ text: words.join(''), words: words.map((w, k) => [from + (k * 3) / words.length, from + ((k + 1) * 3) / words.length, w]) },
    { text: i % 2 === 0 ? 'Dancing on in the light' : 'Never let go of this hand' }] };
});

const sampleScan = (folder: boolean): MmdScan => ({
  songs: folder ? sampleSongs(12) : [sampleSong()],
  ignored: [
    { name: 'Readme.txt', reason: 'not_motion' },
    { name: 'pose_start.vmd', reason: 'no_keys' },
    { name: 'light.vmd', reason: 'light' },
    { name: 'stage_old.x', reason: 'x_file' },
  ],
});

/** As native: a motion call meant for a character no longer current. */
const CHANGED = { ok: false as const, reason: 'character_changed', detail: '角色刚换过，这次没有改' };
/** What native's import tracker throws while another import runs. */
class ImportBusy {
  readonly reason = 'busy';
  readonly detail = '正在切换角色，或另一项导入尚未完成';
}
/** As native's motion and dance ops: an import refused as busy answers `{ok: false, reason, detail}`. */
export const busyReply = (e: unknown) => {
  if (e instanceof ImportBusy) return { ok: false as const, reason: e.reason, detail: e.detail };
  throw e;
};
const TOOL_STAGES: Record<NonNullable<ImportState['kind']>, ImportStage[]> = {
  motion: ['read', 'sample', 'retarget', 'write', 'publish'],
  mmd: ['read', 'write'],
  outfit: ['read', 'compose', 'write', 'publish'],
  package: ['read', 'write', 'publish'],
};

export function fakeImports(character: () => string) {
  const packaged = character();
  const byCharacter: Record<string, AvatarAction[]> = {};
  const imported = (): AvatarAction[] => (byCharacter[character()] ??= []);
  let motionsMade = 0;
  // `songs=<n>`: a library of that many dances, for a check at scale.
  let mmd: MmdEntry[] = Array.from({ length: Number(hashQuery().get('songs')) || 0 }, (_, i) => ({
    id: `mmd_song_${i}`, title: `${i % 3 === 0 ? '极乐净土' : i % 3 === 1 ? 'ゴーストダンス' : 'Bad Apple!!'} ${i + 1}`, durationS: 120 + (i % 150), bgm: i % 7 !== 0 ? { name: 'song.wav', offsetS: null } : null, vocal: null, stage: null, lyrics: null, hasCamera: i % 2 === 0, useCamera: true, ikOff: i % 5 === 4, footIk: 'file' as const, trim: null, faceWeight: 1, marks: i === 2 ? [{ t: 21, name: '副歌' }, { t: 64, name: '' }] : [], importedAt: 1_767_000_000_000 + i * 60_000,
    hasFace: i % 4 !== 0, project: null, role: null, failed: {},
  }));
  let deleted: MmdEntry[] = [];
  let importing = IMPORT_IDLE;
  const importWatchers = new Set<(s: ImportState) => void>();
  const report = (s: ImportState) => {
    importing = s;
    importWatchers.forEach((cb) => cb({ ...s }));
  };
  /** As native: the tool's stages spread over `ms`, then `reload`, then idle just before `done`'s result; once `stopped`, no
   *  further stage. While another import runs, throws ImportBusy (busyReply). */
  const progressed = async <T>(kind: NonNullable<ImportState['kind']>, title: string, ms: number, done: () => T | Promise<T>, stopped = () => false,
    batch: { done?: number; total?: number } = {}): Promise<T> => {
    if (importing.running) throw new ImportBusy();
    const stages = TOOL_STAGES[kind];
    for (const [i, stage] of [...stages, 'reload' as const].entries()) {
      if (stopped()) break;
      report({ running: true, kind, title, stage, fraction: stage === 'reload' ? 1 : i / stages.length, ...batch });
      await new Promise((r) => setTimeout(r, ms / (stages.length + 1)));
    }
    report(IMPORT_IDLE);
    return done();
  };
  /** `character.import` of a motion file: a second's import, for the character it started on. */
  const importMotion = (file: string, hasBgm: boolean, takes: string[] | undefined) => {
    const list = imported();
    return progressed('motion', file, 1000, () => ({ ok: true as const, failed: [], actions: (takes?.map((name) => `${file} · ${name}`) ?? [file]).map((title) => {
      const action = { id: `bvh_sample_${++motionsMade}`, title, durationS: 12.5, hasBgm, format: 'bvh', warnings: [] };
      list.push({
        id: action.id, label: title, enabled: true, section: 'idle', trigger: '导入 BVH · 手动播放', durationS: action.durationS, missingReason: null, playable: true,
        media: { bgm: hasBgm, face: false },
      });
      return action;
    }) }));
  };
  const motions: Pick<AgenticComplexBridge['character'], 'addHerMotion' | 'listImportedMotions' | 'renameMotion' | 'removeMotion' | 'importState' | 'onImport'> = {
    addHerMotion: (c, id, title) => {
      if (c !== character()) return Promise.resolve(CHANGED);
      const list = imported();
      if (list.some((a) => a.id === `generated_${id}`)) return Promise.resolve({ ok: false as const, reason: 'already_imported', detail: id });
      return progressed('motion', title, 600, () => {
        const action = { id: `generated_${id}`, title, durationS: 3, hasBgm: false, format: 'generated', warnings: [] };
        list.push({
          id: action.id, label: title, enabled: true, section: 'idle', trigger: '生成 · 手动播放', durationS: 3, missingReason: null, playable: true,
          media: { bgm: false, face: false }, clips: [`imported_${action.id}`],
        });
        addGenerated(`imported_${action.id}`, title);
        return { ok: true as const, action };
      }).catch(busyReply);
    },
    importState: async () => ({ ...importing }),
    onImport: (cb) => {
      importWatchers.add(cb);
      return () => void importWatchers.delete(cb);
    },
    // The fake library has only the starting character's package; listing another one fails as motion_tool does.
    listImportedMotions: async (c) => {
      if (c !== character()) return CHANGED;
      if (character() !== packaged) return { ok: false, reason: 'internal', detail: `unknown_character: ${character()}` };
      const motions = imported().map((a) => ({
        id: a.id, clip: `imported_${a.id}`, title: a.label, format: a.id.startsWith('generated_') ? 'generated' : 'bvh', durationS: a.durationS ?? 0,
        hasBgm: a.media?.bgm ?? true, warnings: [],
      }));
      return { ok: true, motions };
    },
    renameMotion: async (c, id, title) => {
      if (c !== character()) return CHANGED;
      const motion = imported().find((a) => a.id === id);
      if (!motion) return { ok: false, reason: 'unknown_action' };
      motion.label = title.trim();
      return { ok: true, id, title: title.trim() };
    },
    removeMotion: async (c, id) => {
      if (c !== character()) return CHANGED;
      const list = imported();
      const i = list.findIndex((a) => a.id === id);
      if (i < 0) return { ok: false, reason: 'unknown_action' };
      list.splice(i, 1);
      return { ok: true, id };
    },
  };
  let scans = 0;
  let stopped = false;
  let pending: { token: string; scan: MmdScan } | null = null;
  let made = 0;
  const picked = new Map<string, string>();
  let stagesPicked = 0;
  /** A new dance; `ImportedMotion` of it. */
  const add = (e: Omit<MmdEntry, 'id' | 'failed'>) => {
    const id = `mmd_dance_${++made}`;
    mmd.push({ ...e, id, failed: {} });
    return { id, title: e.title, durationS: e.durationS, hasBgm: e.bgm !== null, format: 'vmd', warnings: [] };
  };
  const ops: AgenticComplexBridge['mmd'] = {
    list: async () => ({ ok: true, entries: mmd.map((e) => ({ ...e })) }),
    // As if the user picked, or dropped on her, a two-dancer project, or picked a folder of songs.
    scan: async (from) => {
      const folder = 'folder' in from && from.folder;
      pending = { token: `scan_${++scans}`, scan: sampleScan(folder) };
      return { ok: true, token: pending.token, scan: sampleScan(folder), folder: folder ? 'サンプル曲集' : null };
    },
    stopImport: async () => void (stopped = true),
    importScan: async (plan) => {
      const taken = pending;
      if (taken === null || taken.token !== plan.token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      pending = null;
      stopped = false;
      const actions: ImportedMotion[] = [];
      const total = plan.songs.reduce((n, s) => n + s.items.length, 0);
      try {
        for (const of of plan.songs) {
          for (const item of of.items) {
            if (stopped) continue;
            const song = taken.scan.songs[of.song]!, body = song.bodies[item.body]!;
            actions.push(await progressed('mmd', item.title, 300 / plan.songs.length, () => add({
              title: item.title, durationS: body.durationS, bgm: item.audio === null ? null : { name: song.audio[item.audio]!.name, offsetS: item.bgmStartS },
              vocal: item.vocal && { name: song.audio[item.vocal.audio]!.name, offsetS: item.vocal.offsetS, volume: item.vocal.volume },
              stage: item.stage === null ? null : { name: song.stages[item.stage]!.name },
              lyrics: item.lyrics && { name: song.lyrics[item.lyrics.file]!.name, offsetS: item.lyrics.offsetS, shown: true }, hasCamera: item.camera !== null, useCamera: true, ikOff: false, footIk: 'file', trim: null, faceWeight: 1, marks: [], importedAt: Date.now(),
              hasFace: item.faces.length > 0 || body.hasMorph, project: of.project, role: body.label,
            }), undefined, total > 1 ? { done: actions.length, total } : {}));
          }
        }
      } catch (e) {
        return busyReply(e);
      }
      return { ok: true, actions, failed: [], left: total - actions.length };
    },
    dropScan: async (token) => {
      if (pending?.token === token) pending = null;
    },
    // As if the user picked song.wav or song.lrc outside the project.
    pickScanFile: async (token, song, kind) => {
      if (pending === null || pending.token !== token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      const name = kind === 'audio' ? 'song.wav' : 'song.lrc', path = `/elsewhere/${name}`;
      const list = pending.scan.songs[song]![kind];
      let at = list.findIndex((a) => a.path === path);
      if (at < 0) at = list.push({ path, name }) - 1;
      return { ok: true, scan: structuredClone(pending.scan), at };
    },
    // As if the user picked a folder of one stage outside the project.
    pickScanStage: async (token, song) => {
      if (pending === null || pending.token !== token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      const picked = { path: '/elsewhere/hall', model: 'hall.pmx', name: 'hall.pmx' }, list = pending.scan.songs[song]!.stages;
      let stage = list.findIndex((s) => s.path === picked.path && s.model === picked.model);
      if (stage < 0) stage = list.push(picked) - 1;
      return { ok: true, scan: structuredClone(pending.scan), stage };
    },
    pickStage: async () => {
      const file = `stage_${++stagesPicked}`;
      picked.set(file, 'stage.pmx');
      return { ok: true, stages: [{ file, name: 'stage.pmx' }] };
    },
    // As if the user picked lyrics.ass, or vocal.wav, then vocal 2.wav.
    pickMedia: async (kind) => {
      const file = `picked_${picked.size + 1}`, name = kind === 'lyrics' ? 'lyrics.ass' : picked.size === 0 ? 'vocal.wav' : `vocal ${picked.size + 1}.wav`;
      picked.set(file, name);
      return { ok: true, file, name };
    },
    setMedia: async (id, { bgm, vocal, stage, lyrics, useCamera, footIk, trim, faceWeight, marks }) => {
      const e = mmd.find((m) => m.id === id);
      if (e === undefined) return { ok: false, reason: 'unknown_action', detail: id };
      const named = ({ file, ...to }: { file?: string }) => ({ ...to, ...(file !== undefined && { name: picked.get(file)! }) });
      if (bgm) e.bgm = { name: '', offsetS: null, ...e.bgm, ...named(bgm) };
      if (vocal) e.vocal = { name: '', offsetS: null, volume: 1, ...e.vocal, ...named(vocal) };
      if (bgm === null) e.bgm = null;
      if (vocal === null || bgm === null) e.vocal = null;
      if (lyrics) e.lyrics = { name: '', offsetS: null, shown: true, ...e.lyrics, ...(lyrics.file !== undefined && { shown: true }), ...named(lyrics) };
      if (lyrics === null) e.lyrics = null;
      Object.assign(e, useCamera !== undefined && { useCamera }, footIk && { footIk }, trim !== undefined && { trim }, faceWeight !== undefined && { faceWeight }, marks && { marks });
      if (stage !== undefined) e.stage = stage && { name: picked.get(stage.file)! };
      return { ok: true, action: { id, title: e.title, durationS: e.durationS, hasBgm: e.bgm !== null, format: 'vmd', warnings: [] } };
    },
    // A cut every 8 s, a mouth open on every other second, music swelling to the middle, a line of the lyrics every 4 s.
    detail: async (id) => {
      const e = mmd.find((m) => m.id === id);
      if (e === undefined) return { ok: false, reason: 'unknown_action', detail: id };
      const bins = Math.ceil(e.durationS * 20);
      const at = (i: number) => ((i + 0.5) / bins) * e.durationS;
      return {
        ok: true,
        detail: {
          id, source: `${e.title}.vmd`,
          face: e.hasFace ? { mapped: ['あ', 'い', 'まばたき'], blinkFromDance: true } : null,
          camera: e.hasCamera ? { cuts: Array.from({ length: Math.floor(e.durationS / 8) }, (_, k) => (k + 1) * 8), fovDeg: [12, 40] } : null,
          lanes: {
            mouth: e.hasFace ? Array.from({ length: bins }, (_, i) => (Math.floor(at(i)) % 2 === 0 ? 0.8 : 0)) : null,
            face: e.hasFace ? Array.from({ length: bins }, (_, i) => 0.5 + 0.4 * Math.sin(at(i) / 3)) : null,
            loudness: e.bgm ? Array.from({ length: bins }, (_, i) => 1 - Math.abs(i / bins - 0.5)) : null,
          },
          lyrics: e.lyrics && { lines: SONG },
        },
      };
    },
    rename: async (id, title) => {
      const e = mmd.find((m) => m.id === id);
      if (e === undefined) return { ok: false, reason: 'unknown_action', detail: id };
      e.title = title.trim();
      return { ok: true, title: e.title };
    },
    remove: async (id) => {
      deleted.push(...mmd.filter((m) => m.id === id));
      mmd = mmd.filter((m) => m.id !== id);
      return { ok: true };
    },
    restore: async (id) => {
      mmd.push(...deleted.filter((m) => m.id === id));
      deleted = deleted.filter((m) => m.id !== id);
      return { ok: true };
    },
    onBake: () => () => {},
  };
  return {
    motions,
    mmd: ops,
    importMotion,
    /** For the packages and appearances of characterImport.ts. */
    progressed,
    /** The imported rows of the current character's `avatar.actions()`. */
    actions: (): AvatarAction[] => imported().map((a) => ({ ...a })),
  };
}
