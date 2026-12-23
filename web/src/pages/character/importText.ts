// Words for what an import inspection says: why a file cannot be imported, a model's licence, the parts it does without.
import type { HeldKind, HeldModel, ModelBase } from '../../bridge/character';
import { failureLine } from '../../domain/errorText';
import { hostReason, motionImportReason } from '../../features/character/labels';
import { labelTable } from '../../features/labelTable';
import i18next, { tKey } from '../../i18n';
import { outfitImportReason } from './labels';

const model = <K extends string>(ids: readonly K[]) => labelTable(ids, (id) => tKey(`features:character.modelImport.${id}`));

/** model_tool's reasons with a sentence of their own, by what comes after `unsupported_model:`. */
const REASON: Record<string, string> =
  model(['no_skeleton', 'motion', 'no_mesh', 'encrypted', 'too_large', 'too_many_files', 'proportions', 'clip_not_finite', 'format', 'unknown_file', 'no_source', 'archive'] as const);
/** Reasons that read as another one. */
const SAME: Record<string, string> = { no_model: 'no_mesh', archive_format: 'archive', archive_names: 'archive', pmx_version: 'format', extension: 'format' };

const list = (names: readonly string[]) => names.join(i18next.t('appCommon:listSeparator'));
/** `id` in `modelImport.<group>`, or itself when there is no word for it. */
const word = (group: 'bone' | 'kind', id: string) => {
  const key = `features:character.modelImport.${group}.${id}`;
  return i18next.exists(key) ? tKey(key) : id;
};

/** Why an installed character cannot lend a model its motions and light. */
export const baseReason = (reason: ModelBase['reason'], lacks: readonly string[]): string =>
  reason === 'no_material' ? i18next.t('features:character.modelImport.base.no_material', { kind: list(lacks.map((k) => word('kind', k))) })
    : i18next.t(`features:character.modelImport.base.${reason ?? 'damaged'}`);

/** A failure of `character.import`; `as` is what the file was imported as, once it was. */
export interface ImportFailure { code: string; detail?: string | undefined; as?: HeldKind | undefined }

/** `failure` in words; `raw` is the tool's own text where the words do not name the cause. */
export function importReason({ code, detail = '', as }: ImportFailure): { text: string; raw?: string } {
  const withRaw = (text: string) => ({ text, ...(detail && !text.includes(detail) ? { raw: detail } : {}) });
  if (code === 'scan_gone') return { text: motionImportReason(code, detail) };
  if (as === 'motion' || as === 'outfit') {
    const text = as === 'motion' ? motionImportReason(code, detail) : outfitImportReason(code, detail);
    return text === hostReason(code) || text === i18next.t('features:character.outfitImportUnknown') ? withRaw(text) : { text };
  }
  const [kind, own = ''] = code.split(':', 2);
  if (kind === 'unsupported_archive') return { text: REASON.archive! };
  if (kind === 'unsupported_texture') return { text: i18next.t('features:character.modelImport.texture', { file: detail }) };
  if (own === 'entry_name') return { text: baseReason('damaged', []), raw: detail };
  if (kind === 'unsupported_base') return { text: baseReason(own as ModelBase['reason'], detail.split(',')) };
  if (kind === 'unsupported_model') {
    if (own === 'missing_bone') return { text: i18next.t('features:character.modelImport.missing_bone', { bones: list(detail.split(',').map((b) => word('bone', b))) }) };
    if (own === 'missing_file') return { text: i18next.t('features:character.modelImport.missing_file', { file: detail }) };
    const known = SAME[own] ?? own;
    return Object.hasOwn(REASON, known) ? { text: REASON[known]! } : { text: i18next.t('features:character.modelImport.unreadable'), raw: detail ? `${own}: ${detail}` : own };
  }
  if (code === 'busy') return { text: motionImportReason(code, detail) };
  // Its detail is the archive reader's own words (a zip structure, an entry name): the sentence says all the user can act on.
  if (code === 'invalid_package') return { text: failureLine({ code }, 'import') };
  return withRaw(failureLine({ code, detail }, 'import'));
}

/** The licence in one line: its name, who may use the model, whether it may be changed, whether it asks for credit; null when the file
 *  says nothing. VRM 1.0 and 0.x name the same facts differently (vrm.py). */
export function licenseText({ license, mayChange }: HeldModel['info']): string | null {
  const text = (key: string) => (typeof license[key] === 'string' ? (license[key] as string).trim() : '');
  const who = text('avatarPermission') || text('allowedUserName');
  const name = text('licenseName') || text('license') || text('copyright') || text('copyrightInformation');
  const parts = [
    name === 'Other' ? '' : name.replaceAll('_', ' '),
    who === 'onlyAuthor' || who === 'OnlyAuthor' ? i18next.t('character:importer.license.onlyAuthor')
      : who === 'onlySeparatelyLicensedPerson' || who === 'ExplicitlyLicensedPerson' ? i18next.t('character:importer.license.granted')
        : who === 'everyone' || who === 'Everyone' ? i18next.t('character:importer.license.everyone') : '',
    mayChange === null ? '' : i18next.t(mayChange ? 'character:importer.license.change' : 'character:importer.license.noChange'),
    text('creditNotation') === 'required' ? i18next.t('character:importer.license.credit') : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** A model's left-out parts, `<code>:<name>`, by what they are; a code without a word stays as it came. */
export function leftOutGroups(codes: readonly string[]): { what: string; names: string }[] {
  const groups = new Map<string, string[]>();
  for (const code of codes) {
    const at = code.indexOf(':');
    const kind = at < 0 ? code : code.slice(0, at);
    const key = `character:importer.left.${kind}`;
    const what = kind === 'missing_texture' ? i18next.t('character:importer.fields.missing') : i18next.exists(key) ? tKey(key) : kind;
    const names = groups.get(what) ?? [];
    groups.set(what, names);
    if (at >= 0) names.push(code.slice(at + 1));
  }
  return [...groups].map(([what, names]) => ({ what, names: list(names) }));
}

const FORMAT: Record<HeldModel['format'], string> = { vrm1: 'VRM 1.0', vrm0: 'VRM 0.x', vrm: 'VRM', pmx: 'PMX', glb: 'GLB', gltf: 'glTF', fbx: 'FBX' };
export const formatText = (f: HeldModel['format']): string => FORMAT[f];

/** Where a character of the user's own model comes from, in one line. */
export const originText = ({ author }: { author: string | null }): string =>
  author ? i18next.t('character:manage.ownBy', { author }) : i18next.t('character:manage.own');
