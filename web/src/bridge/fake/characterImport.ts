// The fake bridge's `character.import`: a folder of packages, one of each relation to what is installed.
// `own=1`: the roster also holds a character made from the user's own model.
import type { CharacterEntry, CharacterOps, HeldFile, HeldModel, ImportInspection, ModelBase, ModelOrigin, PackageAbout, PackageCandidate, PackageInstallResult } from '../character';
import { routes as packaged } from '../../mock/binding';
import type { MockRoute } from '../../mock/types';
import { busyReply, type fakeImports } from './imports';
import type { fakeOutfit } from './outfit';

const picture = (label: string, from: string, to: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><linearGradient id="g" x2="0" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient><rect width="96" height="96" fill="url(#g)"/><circle cx="48" cy="40" r="18" fill="#fff8"/><path d="M14 96a34 34 0 0 1 68 0z" fill="#fff8"/><title>${label}</title></svg>`)}`;

const ABOUT: PackageAbout = {
  head: picture('示例丁', '#8fb7c9', '#3f5a6b'),
  profile: [
    { key: 'english_name', label: '英文名', value: 'Aurora' }, { key: 'basic_0', label: '代号', value: '示例丁' }, { key: 'basic_1', label: '性别', value: '女' },
    { key: 'basic_2', label: '身份认证', value: '示例工业' }, { key: 'basic_3', label: '生日', value: '3月16日' }, { key: 'basic_4', label: '种族', value: '示例种族' },
  ],
  appearances: [{ id: 'default', name: '默认' }, { id: 'full', name: '满潜' }], motions: 177, expressions: 112, voiceLanguages: ['zh'],
  persona: '示例工业的外勤人员，负责野外勘测，也替小队整理记录。做事仔细，话不多，遇到没见过的矿石会停下来看很久。现在借调到你的电脑上，帮你整理资料、盯着任务，闲下来时陪你说说话。',
  bytes: 323627721, origin: null,
};

const NONE = { outfits: 0, motions: 0 };
const PACKAGES: PackageCandidate[] = [
  { index: 0, file: 'aurora.acchar', id: 'aurora', name: '示例丁_character_package_exported_from_the_mod_workbench_v2.3.1_with_all_motions_and_outfits',
    incomingVersion: '1.0.0', installedVersion: null, relation: 'new', installedImports: NONE, outfitsLeft: [], ownModel: false, about: ABOUT },
  { index: 1, file: 'si.acchar', id: 'si', name: '祀', incomingVersion: '1.2.116', installedVersion: '1.2.105', relation: 'newer',
    installedImports: { outfits: 2, motions: 2 }, outfitsLeft: [], ownModel: false, about: { ...ABOUT, head: picture('祀', '#d8c08f', '#6b563f') } },
  { index: 2, file: 'cedar.acchar', id: 'cedar', name: '陈千语',
    incomingVersion: '1.1.0', installedVersion: '1.1.0', relation: 'same', installedImports: { outfits: 1, motions: 1 }, outfitsLeft: [], ownModel: false, about: { ...ABOUT, head: null } },
  { index: 3, file: 'voice_a.acchar', id: 'voice_a', name: '佩丽卡',
    incomingVersion: '1.0.1', installedVersion: '1.0.3', relation: 'older', installedImports: NONE, outfitsLeft: [], ownModel: false, about: { ...ABOUT, head: null } },
  { index: 4, file: 'notes.acchar', error: 'missing_character_definition' },
];

const BASES: ModelBase[] = [
  { id: 'si', name: '祀', usable: true, reason: null, lacks: [], voice: true, materials: true },
  { id: 'voice_a', name: '佩丽卡', usable: true, reason: null, lacks: [], voice: false, materials: false },
  { id: 'cedar', name: '陈千语', usable: false, reason: 'no_material', lacks: ['glass', 'overlay'], voice: true, materials: false },
];
const VRM: HeldModel = {
  format: 'vrm1', members: ['clip.vrm'], member: 'clip.vrm',
  info: { name: 'Pink Claw-Clip Girl', author: 'Sample Studio', version: '3.0', comment: null, mayChange: true, thumbnail: picture('Pink', '#f3b6cb', '#a14f74'),
    license: { avatarPermission: 'everyone', modification: 'allowModificationRedistribution', creditNotation: 'unnecessary', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/' } },
  body: { bones: true, missing: [], expressions: 18, eyes: true, swings: true, physics: true, garments: true }, leftOut: [], missingTextures: [], bytes: 16791024, bases: BASES, base: 'voice_a',
};
const DENIED = { ...VRM, info: { ...VRM.info, name: '大肥鱼', author: 'NeetFan', version: null, mayChange: false, thumbnail: null, license: { avatarPermission: 'onlyAuthor', modification: 'prohibited', creditNotation: 'required' } } };
/** What 重新转换 reads back of a character made from the user's own model. */
const SOURCE: HeldFile = { index: 0, file: 'source.zip', kind: 'model', also: [], model: DENIED, error: null };

/** A character made from the user's own model, as the roster lists her; her persona is blank. */
const own = (id: string, name: string, origin: ModelOrigin): CharacterEntry => ({
  id, name, en: '', version: '1.0.0', appearances: [{ id: 'default', name: '默认', desc: '' }], active: false, voice: false, bytes: 225443840,
  installedAt: Date.parse('2026-12-21T12:00:00'), imports: { outfits: 0, motions: 0 }, origin,
});
const origin = (m: HeldModel): ModelOrigin => ({ kind: 'model', base: 'voice_a', author: m.info.author, version: m.info.version, license: m.info.license });
/** The editable fields of model_tool.py's CARD. */
const BLANK = { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [],
  temper: { energy: 0, joy: 1, hurt: 1, recover: 1, outward: 1, reactions: {}, likes: {} } };

/** A dropped file by its name alone: a song beside one motion is its music, and what is no motion is a mod. */
function dropped(files: File[]): HeldFile[] {
  const names = files.map((f) => f.name), song = names.find((n) => /\.(wav|mp3)$/i.test(n)), rest = names.filter((n) => n !== song);
  return rest.map((file, index): HeldFile => {
    if (/\.(vrm|pmx)$/i.test(file)) return { index, file, kind: 'model', also: [], model: { ...VRM, format: /\.pmx$/i.test(file) ? 'pmx' : 'vrm1', members: [file], member: file, base: 'si' }, error: null };
    const motion = /\.(bvh|glb|gltf|vrma|fbx)$/i.test(file);
    return { index, file, kind: motion ? 'motion' : 'outfit', also: [], model: null, error: null, ...(motion && song && rest.length === 1 && { bgm: song }),
      ...(/\.(glb|fbx)$/i.test(file) && { takes: ['Idle', 'Wave', 'Walk'].map((name, i) => ({ index: i, name, durationS: 2.4 + 3 * i })) }) };
  });
}

export function fakeCharacterImport({ progressed, importMotion }: ReturnType<typeof fakeImports>, outfit: ReturnType<typeof fakeOutfit>, still: boolean, query: () => URLSearchParams) {
  const mine: CharacterEntry[] = query().get('own') === '1' ? [own('whale', '大肥鱼', origin(DENIED))] : [];
  const overrides: Record<string, Record<string, unknown>> = {};
  let last: { task: string; files: HeldFile[]; packages: PackageCandidate[]; rebuild: string | null } | null = null;
  let converting: { task: string; stopped: boolean } | null = null;
  const inspected = (h: { files: HeldFile[]; packages: PackageCandidate[] }, rebuild: string | null = null): ImportInspection => {
    last = { task: `fake-${Math.random().toString(36).slice(2)}`, ...h, rebuild };
    return { ok: true, task: last.task, files: h.files, packages: h.packages };
  };
  const refuse = (reason: string, detail = '') => ({ ok: false as const, reason, detail });
  /** Reports as Electron does and leaves the fake roster as it is. */
  const install = async (items: { index: number; replace: boolean }[], candidates: PackageCandidate[]): Promise<PackageInstallResult> => {
    const asked = new Map(items.map((i) => [i.index, i.replace]));
    const step = (c: PackageCandidate) => ('error' in c ? c.error : !asked.has(c.index) ? 'not_selected' : c.relation === 'same' ? 'same'
      : c.relation !== 'new' && !asked.get(c.index) ? 'not_replaced' : null);
    const todo = candidates.filter((c) => step(c) === null);
    try {
      for (const [i, c] of todo.entries()) await progressed('package', `第 ${i + 1}/${todo.length} 个：${'error' in c ? c.file : c.name}`, still ? 0 : 1500, () => null);
    } catch (e) {
      // As native, whose switch is held by the other import.
      return { ok: false, reason: busyReply(e).detail };
    }
    return { ok: true, results: candidates.map((c) => {
      const base = { index: c.index, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
      const reason = step(c);
      return reason === null ? { ...base, outcome: 'installed' } : { ...base, outcome: 'error' in c ? 'failed' : 'skipped', reason };
    }) };
  };
  type Request = { step: string; task?: string; character?: string; appearance?: string; rebuild?: string; folder?: boolean; name?: string; items?: { index: number; replace: boolean }[];
    index?: number; as?: string; look?: boolean; base?: string; music?: boolean; takes?: number[] };
  const run = async (r: Request, files?: File[]) => {
    if (r.step === 'cancel') {
      if (converting === null || converting.task !== r.task) return { ok: false };
      converting.stopped = true;
      return { ok: true };
    }
    if (r.step === 'inspect' && r.task === undefined) {
      if (r.folder !== undefined) return { ok: true, drop: 'picked' };
      if (files) return inspected({ files: dropped(files), packages: [] });
      const again = mine.find((c) => c.id === r.rebuild) ?? outfit.models.find((m) => m.id === r.rebuild);
      return again ? inspected({ files: [SOURCE], packages: [] }, again.id) : inspected({ files: [], packages: PACKAGES });
    }
    if (r.step === 'rebuild') {
      const { character, appearance } = r, conversion = (converting = { task: r.task!, stopped: false });
      return progressed(appearance === undefined ? 'package' : 'outfit', appearance ?? character!, still ? 0 : 4000,
        () => (conversion.stopped ? refuse('cancelled') : { ok: true, id: appearance ?? character!, name: appearance ?? character!, leftOut: [] }), () => conversion.stopped)
        .catch(busyReply).finally(() => (converting = null));
    }
    if (last === null || last.task !== r.task) return refuse('scan_gone', '识别结果已失效，请重新导入');
    const { packages, rebuild } = last;
    if (r.items) return install(r.items, packages);
    if (r.step === 'music') return { ok: true, bgm: 'song.wav' };
    if (r.as === 'motion') {
      const { file, takes } = last.files[r.index!]!;
      return importMotion(file.replace(/\.[^.]*$/, ''), r.music === true, takes?.filter((x) => r.takes!.includes(x.index)).map((x) => x.name)).catch(busyReply);
    }
    if (r.as === 'outfit') return progressed('outfit', last.files[r.index!]!.file, still ? 0 : 400, outfit.make).catch(busyReply);
    const conversion = (converting = { task: r.task!, stopped: false });
    return progressed('package', r.name!, still ? 0 : 8000, () => {
      if (conversion.stopped) return refuse('cancelled');
      return { ok: true, id: rebuild ?? (r.look ? outfit.makeModel(r.base!, r.name!) : 'imported_model'), name: r.name!, leftOut: [] };
    }, () => conversion.stopped).catch(busyReply).finally(() => (converting = null));
  };
  const binding = (id: string) => ({ character_id: id, revision: 1, voice: null, motion: { driver: 'game', source: 'global' },
    persona: { overrides: overrides[id] ?? {}, defaults: BLANK, user_title: { text: '', fact_id: null }, source: overrides[id] ? 'user' : 'package' } });
  return {
    ops: { import: run } as unknown as Pick<CharacterOps, 'import'>,
    /** Their bindings, blank until the user writes them; every other character's is the mock's. */
    routes: packaged.map((route): MockRoute => ({
      ...route,
      handler: (request) => {
        const id = request.params.character_id ?? '';
        if (!mine.some((c) => c.id === id)) return route.handler(request);
        const p = (request.body as { persona?: { overrides: Record<string, unknown> } | null } | undefined)?.persona;
        if (route.method === 'PUT' && p !== undefined) overrides[id] = p?.overrides ?? {};
        return { status: 200, body: binding(id) };
      },
    })),
    roster: (current: string) => mine.map((c) => ({ ...c, active: c.id === current })),
  };
}
