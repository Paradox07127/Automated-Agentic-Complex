// The fake bridge's `character.import`. `imp=` in the page address picks what the panel, a drop or a token hands over: `package`, `newer`,
// `vrm`, `pmx`, `denied` (its author forbids changes), `nobase` (no character is installed), `motion`, `bad`, `file`, else `many`.
// `own=1`: the roster also holds a character made from the user's own model.
import type { CharacterEntry, CharacterOps, HeldFile, HeldModel, ImportInspection, ModelBase, ModelOrigin, PackageAbout, PackageCandidate, PackageImportRequest, PackageInstallResult } from '../character';
import { routes as packaged } from '../../mock/binding';
import type { MockRoute } from '../../mock/types';
import { busyReply, type fakeImports } from './imports';
import type { fakeOutfit } from './outfit';

const picture = (label: string, from: string, to: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><linearGradient id="g" x2="0" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient><rect width="96" height="96" fill="url(#g)"/><circle cx="48" cy="40" r="18" fill="#fff8"/><path d="M14 96a34 34 0 0 1 68 0z" fill="#fff8"/><title>${label}</title></svg>`)}`;

const ABOUT: PackageAbout = {
  head: picture('示例丁', '#8fb7c9', '#3f5a6b'), portrait: null,
  profile: [
    { key: 'english_name', label: '英文名', value: 'Aurora' }, { key: 'basic_0', label: '代号', value: '示例丁' }, { key: 'basic_1', label: '性别', value: '女' },
    { key: 'basic_2', label: '身份认证', value: '示例工业' }, { key: 'basic_3', label: '生日', value: '3月16日' }, { key: 'basic_4', label: '种族', value: '示例种族' },
  ],
  appearances: [{ id: 'default', name: '默认' }, { id: 'full', name: '满潜' }], motions: 177, expressions: 112, voiceLanguages: ['zh'],
  persona: '示例工业的外勤人员，负责野外勘测，也替小队整理记录。做事仔细，话不多，遇到没见过的矿石会停下来看很久。现在借调到你的电脑上，帮你整理资料、盯着任务，闲下来时陪你说说话。',
  bytes: 323627721, origin: null,
};

const FOLDER = '/Users/demo/Downloads/角色';
const NONE = { outfits: 0, motions: 0 };
/** A new character with a long name, a newer 祀, the installed 陈千语, an older 佩丽卡 and an archive without character.json. */
const PACKAGES: PackageCandidate[] = [
  { index: 0, source: `${FOLDER}/aurora.acchar`, file: 'aurora.acchar', id: 'aurora', name: '示例丁_character_package_exported_from_the_mod_workbench_v2.3.1_with_all_motions_and_outfits',
    incomingVersion: '1.0.0', installedVersion: null, relation: 'new', installedImports: NONE, chainsLost: false, ownModel: false, about: ABOUT },
  { index: 1, source: `${FOLDER}/si.acchar`, file: 'si.acchar', id: 'si', name: '祀', incomingVersion: '1.2.116', installedVersion: '1.2.105', relation: 'newer',
    installedImports: { outfits: 2, motions: 2 }, chainsLost: true, ownModel: false, about: { ...ABOUT, head: picture('祀', '#d8c08f', '#6b563f') } },
  { index: 2, source: `${FOLDER}/cedar.acchar`, file: 'cedar.acchar', id: 'cedar', name: '陈千语',
    incomingVersion: '1.1.0', installedVersion: '1.1.0', relation: 'same', installedImports: { outfits: 1, motions: 1 }, chainsLost: false, ownModel: false, about: { ...ABOUT, head: null } },
  { index: 3, source: `${FOLDER}/voice_a.acchar`, file: 'voice_a.acchar', id: 'voice_a', name: '佩丽卡',
    incomingVersion: '1.0.1', installedVersion: '1.0.3', relation: 'older', installedImports: NONE, chainsLost: false, ownModel: false, about: { ...ABOUT, head: null } },
  { index: 4, source: `${FOLDER}/notes.acchar`, file: 'notes.acchar', error: 'missing_character_definition' },
];

const BASES: ModelBase[] = [
  { id: 'si', name: '祀', usable: false, reason: 'clip', lacks: [] },
  { id: 'voice_a', name: '佩丽卡', usable: true, reason: null, lacks: [] },
  { id: 'cedar', name: '陈千语', usable: false, reason: 'no_material', lacks: ['glass', 'overlay'] },
];
const VRM: HeldModel = {
  format: 'vrm1', members: ['clip.vrm'], member: 'clip.vrm',
  info: { name: 'Pink Claw-Clip Girl', author: 'Sample Studio', version: '3.0', comment: null, mayChange: true, thumbnail: picture('Pink', '#f3b6cb', '#a14f74'),
    license: { avatarPermission: 'everyone', modification: 'allowModificationRedistribution', creditNotation: 'unnecessary', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/' } },
  body: { bones: true, missing: [], expressions: 18, eyes: true, swings: true }, leftOut: [], missingTextures: [], triangles: 43000, bytes: 16791024, bases: BASES, base: 'voice_a',
};
const PMX = (member: string, name: string): HeldModel => ({
  ...VRM, format: 'pmx', members: ['gene-main/Gene.pmx', 'gene-main/Gene_light.pmx'], member,
  info: { name, author: null, version: null, license: {}, mayChange: null, thumbnail: null, comment: '示例模型\r\n(C) 示例工作室\r\nv1.0  2022/2/3\r\nv2.3  2022/10/18' },
  body: { ...VRM.body, expressions: 180 }, leftOut: ['material_morph:青ざめ', 'material_morph:どんより', 'uv_morph:メッシュなし', 'hidden_material:イライラ'],
  missingTextures: ['tex/hair_spa.dds', 'tex/体.png'], bytes: 75058984,
});
const file = (index: number, name: string, more: Partial<HeldFile>): HeldFile => ({ index, file: name, kind: 'model', also: [], model: null, error: null, ...more });
const DENIED = { ...VRM, info: { ...VRM.info, name: '大肥鱼', author: 'NeetFan', version: null, mayChange: false, thumbnail: null, license: { avatarPermission: 'onlyAuthor', modification: 'prohibited', creditNotation: 'required' } } };
const UNKNOWN = file(0, 'notes.txt', { kind: null, error: { code: 'unsupported_model:unknown_file', detail: 'notes.txt' } });

/** The files and packages of one case. */
function held(q: string | null): { files: HeldFile[]; packages: PackageCandidate[] } {
  const files = (...f: HeldFile[]) => ({ files: f, packages: [] });
  switch (q) {
    case 'package': return { files: [], packages: [{ ...PACKAGES[0]!, name: '示例丁' } as PackageCandidate] };
    case 'newer': return { files: [], packages: [{ ...PACKAGES[1]!, index: 0 }] };
    case 'vrm': return files(file(0, 'clip.vrm', { model: VRM }));
    case 'pmx': return files(file(0, 'gene.zip', { model: PMX('gene-main/Gene.pmx', 'ジェネ / Gene'), also: ['dance'] }));
    case 'denied': return files(file(0, 'whale.vrm', { model: DENIED }));
    case 'nobase': return files(file(0, 'clip.vrm', { model: { ...VRM, bases: [], base: null } }));
    case 'motion': return files(file(0, 'wave.vrma', { kind: 'motion' }));
    case 'bad': return files(file(0, 'statue.glb', { model: { ...VRM, format: 'glb', info: { name: null, author: null, version: null, comment: null, license: {}, mayChange: null, thumbnail: null },
      leftOut: [], bytes: 77903772 }, error: { code: 'unsupported_model:no_skeleton', detail: '' } }));
    case 'file': return files(UNKNOWN);
    default: return { files: [], packages: PACKAGES };
  }
}

/** A character made from the user's own model, as the roster lists her; her persona is blank. */
const own = (id: string, name: string, origin: ModelOrigin): CharacterEntry => ({
  id, name, en: '', version: '1.0.0', appearances: [{ id: 'default', name: '默认', desc: '' }], active: false, voice: false, bytes: 225443840,
  installedAt: Date.parse('2026-12-21T12:00:00'), imports: { outfits: 0, motions: 0 }, origin,
});
const origin = (m: HeldModel): ModelOrigin => ({ kind: 'model', base: 'voice_a', author: m.info.author, version: m.info.version, license: m.info.license });
/** The editable fields of model_tool.py's CARD. */
const BLANK = { identity: '', personality: '', relationship: '', tone_rules: [], catchphrases: [] };

export function fakeCharacterImport(progressed: ReturnType<typeof fakeImports>['progressed'], still: boolean, query: () => URLSearchParams, outfit: ReturnType<typeof fakeOutfit>['ops']) {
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
      const base = { index: c.index, source: c.source, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
      const reason = step(c);
      return reason === null ? { ...base, outcome: 'installed' } : { ...base, outcome: 'error' in c ? 'failed' : 'skipped', reason };
    }) };
  };
  type Request = { step: string; task?: string; index?: number; member?: string; rebuild?: string; as?: string; name?: string; items?: { index: number; replace: boolean }[] };
  const run = async (r: Request) => {
    if (r.step === 'cancel') {
      if (converting === null || converting.task !== r.task) return { ok: false };
      converting.stopped = true;
      return { ok: true };
    }
    if (r.step === 'inspect' && r.task === undefined) {
      const again = mine.find((c) => c.id === r.rebuild);
      return again ? inspected({ files: [file(0, 'source.zip', { model: DENIED })], packages: [] }, again.id) : inspected(held(query().get('imp')));
    }
    if (last === null || last.task !== r.task) return refuse('scan_gone', '识别结果已失效，请重新导入');
    const { files, packages, rebuild } = last;
    if (r.items) return install(r.items, packages);
    if (r.as === 'dance') return { ok: true, drop: 'fake-drop' };
    const f = files.find((x) => x.index === r.index)!;
    if (r.step === 'inspect') {
      f.model = PMX(r.member!, r.member!.includes('light') ? 'ジェネ / Gene (light)' : 'ジェネ / Gene');
      return { ok: true, task: last.task, files, packages };
    }
    if (r.as === 'outfit') return outfit.importOutfit();
    if (r.as === 'motion') return progressed('motion', f.file, 600, () => ({ ok: true, action: { id: 'imported_wave', title: 'wave', durationS: 3, hasBgm: false, format: 'vrma', warnings: [] } })).catch(busyReply);
    const conversion = (converting = { task: r.task!, stopped: false });
    return progressed('package', r.name!, still ? 0 : 8000, () => {
      if (conversion.stopped) return refuse('cancelled');
      if (rebuild !== null) return { ok: true, id: rebuild, name: r.name!, leftOut: [] };
      const id = `model${mine.length + 1}`;
      mine.push(own(id, r.name!, origin(f.model!)));
      return { ok: true, id, name: r.name!, leftOut: [] };
    }, () => conversion.stopped).catch(busyReply).finally(() => (converting = null));
  };
  const importPackage = async (r: PackageImportRequest) => {
    if (r.step === 'install') return last?.task === r.token ? install(r.items, last.packages) : { ok: false, reason: '识别结果已失效，请重新导入' };
    inspected({ files: [], packages: PACKAGES });
    return { ok: true, token: last!.task, candidates: PACKAGES };
  };
  const binding = (id: string) => ({ character_id: id, revision: 1, voice: null, motion: { driver: 'game', source: 'global' },
    persona: { overrides: overrides[id] ?? {}, defaults: BLANK, source: overrides[id] ? 'user' : 'package' } });
  return {
    ops: { import: run, importPackage } as unknown as Pick<CharacterOps, 'import' | 'importPackage'>,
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
