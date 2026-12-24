// The fake bridge's imported motions: per-character imports, the shared MMD library (`mmd.*`), their `avatar.actions()` rows
// the library's bake after a switch, and the progress of a running import.
import { CHARACTERS } from '../../mock/fixtures';
import type { AvatarAction, AgenticComplexBridge, ImportedMotion, MmdEntry } from '../protocol';
import { IMPORT_IDLE, type ImportStage, type ImportState, MMD_SYNC_IDLE, type MmdScan, type MmdSong, type MmdSyncState } from '../../../../protocol/ui-bridge/motion.mts';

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
  audio: [{ path: `${ROOT}/サンプルダンス_inst.wav`, name: 'サンプルダンス_inst.wav' }],
  suggested: { body: 0, face: null, camera: 0, audio: 0, bgmStartS: -0.633 },
});

/** A folder of `n` songs, each a file or two; the second one's body is too long. */
const sampleSongs = (n: number): MmdSong[] => Array.from({ length: n }, (_, i) => (i === 0 ? sampleSong() : {
  title: `サンプルソング ${i + 1}`,
  bodies: [{ path: `${ROOT}/${i}/dance.vmd`, name: 'dance.vmd', label: 'dance', model: 'サンプルモデルA ver1.20', durationS: i === 1 ? 400 : 180 + i, placeFrame: null, hasMorph: i % 3 === 0 }],
  faces: [],
  cameras: i % 2 === 0 ? [{ path: `${ROOT}/${i}/camera.vmd`, name: 'camera.vmd', durationS: 180 + i, placeFrame: null }] : [],
  audio: i % 4 === 3 ? [] : [{ path: `${ROOT}/${i}/song.mp3`, name: 'song.mp3' }],
  suggested: { body: 0, face: null, camera: i % 2 === 0 ? 0 : null, audio: i % 4 === 3 ? null : 0, bgmStartS: null },
}));

const sampleScan = (folder: boolean): MmdScan => ({
  songs: folder ? sampleSongs(12) : [sampleSong()],
  ignored: [
    { name: 'Readme.txt', reason: 'not_motion' },
    { name: 'pose_start.vmd', reason: 'no_keys' },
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
  mmd: ['read', 'sample', 'retarget', 'write', 'publish'],
  outfit: ['read', 'compose', 'write', 'publish'],
  package: ['read', 'write', 'publish'],
};

export function fakeImports(character: () => string) {
  const packaged = character();
  const byCharacter: Record<string, AvatarAction[]> = {};
  const imported = (): AvatarAction[] => (byCharacter[character()] ??= []);
  let motionsMade = 0;
  const mmd: MmdEntry[] = [];
  let sync = MMD_SYNC_IDLE;
  const watchers = new Set<(s: MmdSyncState) => void>();
  const push = (s: MmdSyncState) => {
    sync = s;
    watchers.forEach((cb) => cb({ ...s }));
  };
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
        media: { bgm: hasBgm, face: false, camera: false },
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
          media: { bgm: false, face: false, camera: false },
        });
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
        hasBgm: a.media?.bgm ?? true, createdAt: null, warnings: [],
      }));
      return { ok: true, motions };
    },
    renameMotion: async (c, id, title) => {
      if (c !== character()) return CHANGED;
      const motion = mmd.find((e) => e.id === id) ?? imported().find((a) => a.id === id);
      if (!motion) return { ok: false, reason: 'unknown_action' };
      if ('title' in motion) motion.title = title.trim();
      else motion.label = title.trim();
      return { ok: true, id, title: title.trim() };
    },
    removeMotion: async (c, id) => {
      if (c !== character()) return CHANGED;
      const list: Array<{ id: string }> = mmd.some((e) => e.id === id) ? mmd : imported();
      const i = list.findIndex((a) => a.id === id);
      if (i < 0) return { ok: false, reason: 'unknown_action' };
      list.splice(i, 1);
      return { ok: true, id };
    },
  };
  let scans = 0;
  let pending: { token: string; scan: MmdScan } | null = null;
  let made = 0;
  /** A dance baked for her and pending for the others; `ImportedMotion` of it. */
  const add = (e: Omit<MmdEntry, 'id' | 'createdAt' | 'characters'>) => {
    const id = `mmd_dance_${++made}`;
    mmd.push({
      ...e, id, createdAt: new Date().toISOString(),
      characters: CHARACTERS.map((c) => ({ id: c.id, state: c.id === character() ? 'baked' : 'pending', reason: null })),
    });
    return { id, title: e.title, durationS: e.durationS, hasBgm: e.hasBgm, format: 'vmd', warnings: [] };
  };
  const ops: AgenticComplexBridge['mmd'] = {
    list: async () => ({ ok: true, entries: mmd.map((e) => ({ ...e, characters: e.characters.map((c) => ({ ...c })) })) }),
    // As if the user picked, or dropped on her, a two-dancer project, or picked a folder of songs.
    scan: async (from) => {
      const folder = 'folder' in from && from.folder;
      pending = { token: `scan_${++scans}`, scan: sampleScan(folder) };
      return { ok: true, token: pending.token, scan: sampleScan(folder) };
    },
    stopImport: async () => {},
    importScan: async (plan) => {
      const taken = pending;
      if (taken === null || taken.token !== plan.token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      pending = null;
      const actions: ImportedMotion[] = [];
      try {
        const total = plan.songs.reduce((n, s) => n + s.items.length, 0);
        for (const of of plan.songs) {
          for (const item of of.items) {
            const body = taken.scan.songs[of.song]!.bodies[item.body]!;
            actions.push(await progressed('mmd', item.title, 300 / plan.songs.length, () => add({
              title: item.title, durationS: body.durationS, hasBgm: of.audio !== null, hasCamera: of.camera !== null,
              hasFace: of.face !== null || body.hasMorph, project: of.project, role: body.label,
            }), undefined, total > 1 ? { done: actions.length, total } : {}));
          }
        }
      } catch (e) {
        return busyReply(e);
      }
      return { ok: true, actions, failed: [], left: 0 };
    },
    dropScan: async (token) => {
      if (pending?.token === token) pending = null;
    },
    // As if the user picked song.wav outside the project.
    pickScanAudio: async (token, song) => {
      if (pending === null || pending.token !== token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      const path = '/elsewhere/song.wav';
      const list = pending.scan.songs[song]!.audio;
      let audio = list.findIndex((a) => a.path === path);
      if (audio < 0) audio = list.push({ path, name: 'song.wav' }) - 1;
      return { ok: true, scan: structuredClone(pending.scan), audio };
    },
    // `pick` as if the user picked off vocal.wav.
    setMedia: async (id, media) => {
      const e = mmd.find((m) => m.id === id);
      if (e === undefined) return { ok: false, reason: 'unknown_action', detail: id };
      return progressed('mmd', media.bgm === 'pick' ? 'off vocal' : '', 200, () => {
        e.hasBgm = media.bgm === 'pick';
        return { ok: true as const, action: { id, title: e.title, durationS: e.durationS, hasBgm: e.hasBgm, format: 'vmd', warnings: [] } };
      }).catch(busyReply);
    },
    // A cut every 8 s, a mouth open on every other second, music swelling to the middle.
    detail: async (id) => {
      const e = mmd.find((m) => m.id === id);
      if (e === undefined) return { ok: false, reason: 'unknown_action', detail: id };
      if (!e.characters.some((c) => c.state === 'baked')) return { ok: false, reason: 'not_baked', detail: id };
      const bins = 600;
      const at = (i: number) => ((i + 0.5) / bins) * e.durationS;
      return {
        ok: true,
        detail: {
          id, source: `${e.title}.vmd`,
          face: e.hasFace ? { mapped: ['あ', 'い', 'まばたき'], unmapped: ['てへぺろ'], blinkFromDance: true } : null,
          camera: e.hasCamera ? { cuts: Array.from({ length: Math.floor(e.durationS / 8) }, (_, k) => (k + 1) * 8), fovDeg: [12, 40] } : null,
          bgm: e.hasBgm ? { name: 'song.wav', offsetS: 0 } : null,
          lanes: {
            bins,
            mouth: e.hasFace ? Array.from({ length: bins }, (_, i) => (Math.floor(at(i)) % 2 === 0 ? 0.8 : 0)) : null,
            loudness: e.hasBgm ? Array.from({ length: bins }, (_, i) => 1 - Math.abs(i / bins - 0.5)) : null,
          },
        },
      };
    },
    syncState: async () => ({ ...sync }),
    onSync: (cb) => {
      watchers.add(cb);
      return () => void watchers.delete(cb);
    },
  };
  return {
    motions,
    mmd: ops,
    importMotion,
    /** For the packages and appearances of characterImport.ts. */
    progressed,
    /** The imported rows of the current character's `avatar.actions()`: her own imports, then the library's dances baked into her. */
    actions: (): AvatarAction[] => [
      ...imported().map((a) => ({ ...a })),
      ...mmd.filter((e) => e.characters.some((c) => c.id === character() && c.state === 'baked')).map((e) => ({
        id: e.id, label: e.title, enabled: true, section: 'idle', trigger: '导入 VMD · 手动播放', durationS: e.durationS, missingReason: null, playable: true,
        media: { bgm: e.hasBgm, face: e.hasFace, camera: e.hasCamera },
      })),
    ],
    /** As native, bakes the dances she lacks in the background once she is on the desktop. */
    switched: (id: string) => {
      const due = mmd.filter((e) => e.characters.some((c) => c.id === id && c.state === 'pending'));
      if (due.length === 0) return;
      setTimeout(() => push({ running: true, character: id, total: due.length, done: 0, failed: 0, stage: 'write', fraction: 0 }));
      setTimeout(() => {
        due.forEach((e) => e.characters.forEach((c) => c.id === id && (c.state = 'baked')));
        push(MMD_SYNC_IDLE);
      }, 1000);
    },
  };
}
