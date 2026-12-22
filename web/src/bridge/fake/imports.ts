// The fake bridge's imported motions: per-character imports, the shared MMD library (`mmd.*`), their `avatar.actions()` rows
// the library's bake after a switch, and the progress of a running import.
import { CHARACTERS } from '../../mock/fixtures';
import type { AvatarAction, AgenticComplexBridge, BridgeError, ImportedMotion, MmdEntry } from '../protocol';
import { IMPORT_IDLE, type ImportStage, type ImportState, MMD_SYNC_IDLE, type MmdScan, type MmdSyncState } from '../../../../protocol/ui-bridge/motion.mts';

const ROOT = '/tmp/agentic-complex-mmd-scan/scan';

/** A two-dancer project as motion_tool mmd-scan sorts it: two bodies placed 19 frames before the song, a camera, the music. */
const sampleScan = (): MmdScan => ({
  title: 'サンプルダンス',
  root: ROOT,
  bodies: [
    { path: `${ROOT}/サンプルダンス_SampleDancerA_v1.1[f-19].vmd`, name: 'サンプルダンス_SampleDancerA_v1.1[f-19].vmd', label: 'SampleDancerA',
      model: 'サンプルモデルA ver1.20', durationS: 223.33, placeFrame: -19, hasMorph: true },
    { path: `${ROOT}/サンプルダンス_SampleDancerB_v1.1[f-19].vmd`, name: 'サンプルダンス_SampleDancerB_v1.1[f-19].vmd', label: 'SampleDancerB',
      model: 'サンプルモデルB ver1.10', durationS: 220.4, placeFrame: -19, hasMorph: true },
  ],
  faces: [],
  cameras: [{ path: `${ROOT}/camera_v1.0.vmd`, name: 'camera_v1.0.vmd', durationS: 223, placeFrame: null }],
  audio: [{ path: `${ROOT}/サンプルダンス_inst.wav`, name: 'サンプルダンス_inst.wav' }],
  ignored: [
    { name: 'Readme.txt', reason: 'not_motion' },
    { name: 'pose_start.vmd', reason: 'no_keys' },
  ],
  suggested: { body: 0, face: null, camera: 0, audio: 0, bgmStartS: -0.633 },
});

/** The dance library the demo opens with, as the mockup draws it: 雨后 not yet baked into her, 夏日祭 without its music. */
const DANCES: Array<Omit<MmdEntry, 'id' | 'createdAt' | 'characters'> & { baked: boolean }> = [
  { title: '晴天小调', durationS: 178, hasBgm: true, hasCamera: true, hasFace: true, project: '晴天小调', role: null, baked: true },
  { title: '夜空花火', durationS: 204, hasBgm: true, hasCamera: true, hasFace: false, project: '夜空花火', role: null, baked: true },
  { title: '回旋木马', durationS: 250, hasBgm: true, hasCamera: false, hasFace: true, project: '回旋木马', role: null, baked: true },
  { title: '夏日祭', durationS: 115, hasBgm: false, hasCamera: true, hasFace: false, project: '夏日祭', role: null, baked: true },
  { title: '雨后', durationS: 140, hasBgm: true, hasCamera: false, hasFace: false, project: '雨后', role: null, baked: false },
];
/** The inspector's figures for a seeded dance (by title); an imported one gets the generic ones. */
const DANCE_DETAIL: Record<string, { offsetS: number; morphs: number; cuts: number; fovDeg: [number, number] }> = {
  晴天小调: { offsetS: 0.12, morphs: 12, cuts: 34, fovDeg: [18, 45] },
};
const MORPHS = ['あ', 'い', 'う', 'え', 'お', 'まばたき', '笑い', 'ウィンク', 'ウィンク右', 'はぅ', 'びっくり', 'じと目'];
/** Her own imported and generated motions the demo opens with. */
const OWN: AvatarAction[] = [
  { id: 'imported_cheer_wave', label: '元气招手', section: 'react', trigger: '导入 VMD · 手动播放', durationS: 2.8, media: { bgm: false, face: true, camera: true } },
  { id: 'imported_stretch_set', label: '伸展操', section: 'idle', trigger: '导入 VMD · 手动播放', durationS: 6.4, media: { bgm: true, face: false, camera: false } },
  { id: 'generated_wave_spin', label: '开心地挥手再转一圈', section: 'touch', trigger: '生成 · 手动播放', durationS: 2.8, media: { bgm: false, face: false, camera: false } },
  { id: 'generated_chin_rest', label: '托腮发呆', section: 'idle', trigger: '生成 · 手动播放', durationS: 3.6, media: { bgm: false, face: false, camera: false } },
].map((a) => ({ ...a, enabled: true, defaultEnabled: true, isNew: false, missingReason: null, playable: true }));

/** As native: a motion call meant for a character no longer current. */
const CHANGED = { ok: false as const, reason: 'character_changed', detail: '角色刚换过，这次没有改' };
/** What native's import tracker throws while another import runs. */
class ImportBusy {
  readonly reason = 'busy';
  readonly detail = '正在切换角色，或另一项导入尚未完成';
}
/** As native's motion, dance and voice pack ops: an import refused as busy answers `{ok: false, reason, detail}`. */
export const busyReply = (e: unknown) => {
  if (e instanceof ImportBusy) return { ok: false as const, reason: e.reason, detail: e.detail };
  throw e;
};
/** As native's outfit ops: an import refused as busy rejects with code `busy`. */
export const busyFailure = (e: unknown): never => {
  throw e instanceof ImportBusy ? ({ code: e.reason, detail: e.detail } satisfies BridgeError) : e;
};
const TOOL_STAGES: Record<NonNullable<ImportState['kind']>, ImportStage[]> = {
  motion: ['read', 'sample', 'retarget', 'write', 'publish'],
  mmd: ['read', 'sample', 'retarget', 'write', 'publish'],
  outfit: ['read', 'compose', 'write', 'publish'],
  package: ['read', 'write', 'publish'],
  // A voice pack's upload in four steps, then its install.
  voice: ['upload', 'upload', 'upload', 'upload', 'install'],
};

/** `board`: open with the mockup's imports and dances (`board=1` in the page address); otherwise with none. */
export function fakeImports(character: () => string, board = false) {
  const packaged = character();
  const byCharacter: Record<string, AvatarAction[]> = { [packaged]: board ? OWN.map((a) => ({ ...a })) : [] };
  /** The current character's own imported and generated motions. */
  const imported = (): AvatarAction[] => (byCharacter[character()] ??= []);
  // The imported ids handed out so far.
  let motionsMade = 0;
  const mmd: MmdEntry[] = (board ? DANCES : []).map(({ baked, ...e }, i) => ({
    ...e, id: `mmd_dance_${i + 1}`, createdAt: new Date(2026, 9, 12 + i).toISOString(),
    characters: CHARACTERS.map((c) => ({ id: c.id, state: baked && c.id === packaged ? 'baked' : 'pending', reason: null })),
  }));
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
   *  further stage. While another import runs, throws ImportBusy (busyReply, busyFailure). */
  const progressed = async <T>(kind: NonNullable<ImportState['kind']>, title: string, ms: number, done: () => T | Promise<T>, stopped = () => false): Promise<T> => {
    if (importing.running) throw new ImportBusy();
    const stages = TOOL_STAGES[kind];
    for (const [i, stage] of [...stages, 'reload' as const].entries()) {
      if (stopped()) break;
      report({ running: true, kind, title, stage, fraction: stage === 'reload' ? 1 : i / stages.length });
      await new Promise((r) => setTimeout(r, ms / (stages.length + 1)));
    }
    report(IMPORT_IDLE);
    return done();
  };
  const motions: Pick<AgenticComplexBridge['character'], 'importMotion' | 'addHerMotion' | 'listImportedMotions' | 'renameMotion' | 'removeMotion' | 'importState' | 'onImport'> = {
    // As if the user picked a .vmd and a BGM and the import took a second.
    // As native holds a switch until the import ends, its motion goes to the character it started on.
    importMotion: () => {
      const list = imported();
      return progressed('motion', '示例舞蹈', 1000, () => {
        const action = { id: `mmd_sample_${++motionsMade}`, title: '示例舞蹈', durationS: 12.5, hasBgm: true, format: 'vmd', warnings: [] };
        list.push({
          id: action.id, label: action.title, enabled: true, defaultEnabled: true, section: 'idle', trigger: '导入 VMD · 手动播放', durationS: action.durationS, isNew: true, missingReason: null, playable: true,
          media: { bgm: true, face: false, camera: false },
        });
        return { ok: true as const, action };
      }).catch(busyReply);
    },
    addHerMotion: (c, id, title) => {
      if (c !== character()) return Promise.resolve(CHANGED);
      const list = imported();
      if (list.some((a) => a.id === `generated_${id}`)) return Promise.resolve({ ok: false as const, reason: 'already_imported', detail: id });
      return progressed('motion', title, 600, () => {
        const action = { id: `generated_${id}`, title, durationS: 3, hasBgm: false, format: 'generated', warnings: [] };
        list.push({
          id: action.id, label: title, enabled: true, defaultEnabled: true, section: 'idle', trigger: '生成 · 手动播放', durationS: 3, isNew: true, missingReason: null, playable: true,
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
        id: a.id, clip: `imported_${a.id}`, title: a.label, format: a.id.startsWith('generated_') ? 'generated' : 'vmd', durationS: a.durationS ?? 0,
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
  // The one scan the shell keeps, and the ids handed out so far.
  let scans = 0;
  let pending: { token: string; scan: MmdScan } | null = null;
  let made = mmd.length;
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
    // As if the user picked, or dropped on her, a two-dancer project.
    scan: async () => {
      pending = { token: `scan_${++scans}`, scan: sampleScan() };
      return { ok: true, token: pending.token, scan: sampleScan() };
    },
    // Short: bridge-returns runs every avatar fixture within one 5 s test.
    importScan: async (plan) => {
      const taken = pending;
      if (taken === null || taken.token !== plan.token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入', actions: [] };
      pending = null;
      const actions: ImportedMotion[] = [];
      try {
        for (const item of plan.items) {
          const body = taken.scan.bodies[item.body]!;
          actions.push(await progressed('mmd', item.title, 300 / plan.items.length, () => add({
            title: item.title, durationS: body.durationS, hasBgm: plan.audio !== null, hasCamera: plan.camera !== null,
            hasFace: plan.face !== null || body.hasMorph, project: plan.project, role: body.label,
          })));
        }
      } catch (e) {
        return { ...busyReply(e), actions };
      }
      return { ok: true, actions };
    },
    dropScan: async (token) => {
      if (pending?.token === token) pending = null;
    },
    // As if the user picked song.wav outside the project.
    pickScanAudio: async (token) => {
      if (pending === null || pending.token !== token) return { ok: false, reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };
      const path = '/elsewhere/song.wav';
      let audio = pending.scan.audio.findIndex((a) => a.path === path);
      if (audio < 0) audio = pending.scan.audio.push({ path, name: 'song.wav' }) - 1;
      return { ok: true, scan: { ...pending.scan, audio: [...pending.scan.audio] }, audio };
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
      const seeded = DANCE_DETAIL[e.title];
      const cuts = seeded ? Array.from({ length: seeded.cuts }, (_, k) => Math.round(((k + 1) * e.durationS * 10) / (seeded.cuts + 1)) / 10)
        : Array.from({ length: Math.floor(e.durationS / 8) }, (_, k) => (k + 1) * 8);
      return {
        ok: true,
        detail: {
          id, source: `${e.title}.vmd`,
          face: e.hasFace ? { mapped: seeded ? MORPHS.slice(0, seeded.morphs) : ['あ', 'い', 'まばたき'], unmapped: ['てへぺろ'], blinkFromDance: true } : null,
          camera: e.hasCamera ? { cuts, fovDeg: seeded?.fovDeg ?? [12, 40] } : null,
          bgm: e.hasBgm ? { name: 'song.wav', offsetS: seeded?.offsetS ?? 0 } : null,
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
    /** For `character.importOutfit`, which lives in outfit.ts. */
    progressed,
    /** The imported rows of the current character's `avatar.actions()`: her own imports, then the library's dances baked into her. */
    actions: (): AvatarAction[] => [
      ...imported().map((a) => ({ ...a })),
      ...mmd.filter((e) => e.characters.some((c) => c.id === character() && c.state === 'baked')).map((e) => ({
        id: e.id, label: e.title, enabled: true, defaultEnabled: true, section: 'idle', trigger: '导入 VMD · 手动播放', durationS: e.durationS, isNew: true, missingReason: null, playable: true,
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
