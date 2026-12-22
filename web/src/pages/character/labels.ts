// Words for the backend keys the character page shows: action sections, adjusted switches, outfit import reasons and warnings.
import { bridgeFailure, failureEntry, failureWords } from '../../domain/errorText';
import i18next from '../../i18n';
import { hostReason } from '../../features/character/labels';
import { labelTable } from '../../features/labelTable';

/** Action section names and notes. */
export const SECTIONS: Record<string, { name: string; note: string }> = labelTable(['talk', 'react', 'idle', 'move', 'touch', 'battle'] as const, (id) => ({
  name: i18next.t(`features:character.section.${id}.name`),
  note: i18next.t(`features:character.section.${id}.note`),
}));

/** The voice languages 这个角色包 names in words; another shows its code. */
type Lang = 'zh' | 'en' | 'ja';
const LANGS: ReadonlySet<string> = new Set<Lang>(['zh', 'en', 'ja']);
export const voiceLanguage = (code: string): string => (LANGS.has(code) ? i18next.t(`character:name.lang.${code as Lang}`) : code.toUpperCase());

const MB = 1024 ** 2;
/** A package's size: whole MB, GB with one decimal from 1 GB. */
export const sizeText = (bytes: number) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / MB))} MB`);

/** Why the host changed a switch back after a save. */
export const ADJUSTED: Record<string, string> = labelTable(['required', 'missing', 'last_in_section'] as const, (id) => i18next.t(`features:character.adjusted.${id}`));

/** outfit_tool's reason codes (IMPORT_REASONS and its own) for an EFMI mod it did not import or an appearance it did not remove. */
const OUTFIT_IMPORT_REASON: Record<string, string> = labelTable(
  [
    'unsupported_mod', 'merged_skeleton', 'unsafe_path', 'unmapped_component', 'bone_out_of_range', 'missing_channel', 'texture_mismatch',
    'nothing_to_import', 'not_this_character', 'unsupported_texture_format', 'unsupported_geometry', 'geometry_invalid', 'channel_unresolved',
    'geometry_too_large', 'ambiguous_ini', 'absent_template_mesh', 'absent_template_submesh', 'index_format', 'unknown_bone', 'duplicate_bone',
    'duplicate_submesh', 'graph_store_missing', 'skin_matrices_layout', 'channel_size', 'texture_size', 'buffer_size', 'mod_too_large',
    'duplicate_appearance', 'invalid_mapping', 'invalid_slot_hints', 'invalid_lod1_bones', 'invalid_mod_settings', 'busy', 'validate_failed',
    'not_imported',
  ] as const,
  (id) => i18next.t(`features:character.outfitImport.${id}`),
);

/** Said for an outfit_tool code this page has no words for. */

/** A rejected shell op in words: 当前版本暂不支持 for `not_implemented`, the shared table's reason for a code it has, the shell's own
 *  sentence (written in the UI's language) for `failed`; anything else reads as not finished and goes to the console as it came. */
export function shellFailure(e: unknown): string {
  const { code, detail } = bridgeFailure(e);
  if (code === 'not_implemented') return i18next.t('features:character.notSupported');
  if (code && failureEntry(code)) return failureWords({ code }).reason;
  if (code === 'failed' && detail) return detail;
  console.warn('shell op failed', e);
  return i18next.t('domain:errorText.unfinished.any');
}

/** Codes whose detail names the mod's file or section after the code: `n` is that name. */
const OUTFIT_IMPORT_NAMED: Record<string, (n: string) => string> = labelTable(
  ['unmapped_component', 'texture_mismatch', 'ambiguous_ini'] as const,
  (id) => (n: string) => i18next.t(`features:character.outfitImportNamed.${id}`, { name: n }),
);

/** `unsupported_geometry:<kind>:<name>` and `geometry_invalid:<kind>:<name>` by kind; `n` is the mod's section or resource. */
const OUTFIT_GEOMETRY: Record<string, (n: string) => string> = {
  ...labelTable(
    ['custom_shader_output', 'shapekey_default', 'stream_only', 'buffer_layout', 'no_draw', 'submesh', 'bone_unresolved', 'buffer_size', 'index_range', 'stream_count', 'virtual_bones'] as const,
    (id) => (n: string) => i18next.t(`features:character.outfitGeometry.${id}`, { name: n }),
  ),
  unknown_bone: () => OUTFIT_IMPORT_REASON.unknown_bone!,
};

/** An outfit import failure in words. The detail holds `<reason>:<parts>` (the app puts the mod folder in front);
 * `internal` shows the detail itself, the only place it says the cause. */
export const outfitImportReason = (reason: string, detail: string | undefined): string => {
  const at = detail?.indexOf(`${reason}:`) ?? -1;
  const [first = '', second = ''] = at < 0 ? [] : detail!.slice(at + reason.length + 1).split(':').map((p) => p.trim());
  const geometry = reason === 'unsupported_geometry' || reason === 'geometry_invalid';
  const named = geometry ? OUTFIT_GEOMETRY[first] : OUTFIT_IMPORT_NAMED[reason];
  const name = geometry || reason === 'texture_mismatch' ? second : first;
  if (named && name) return named(name);
  if (reason === 'unsupported_mod' && first === 'nothing_to_import') return OUTFIT_IMPORT_REASON.nothing_to_import!;
  const own = OUTFIT_IMPORT_REASON[reason] ?? (reason === 'internal' && detail ? detail : null);
  return own ?? (failureEntry(reason) ? hostReason(reason) : i18next.t('features:character.outfitImportUnknown'));
};

/** Names in the display language's quotes, one after another: 「a」「b」. */
const quoted = (names: readonly string[]) => i18next.t('features:character.quoted', { names: names.join(i18next.t('features:character.quoteJoin')) });

const OUTFIT_WARNING_NAMED = [
  'texture_unbound', 'texture_unsupported', 'external_namespace', 'needs_mips', 'format_tag', 'geometry_not_applied', 'stale_hash', 'stream_only_ignored',
  'custom_shader_ignored', 'shapekey_ignored', 'morph_ignored', 'weights_renormalized', 'zero_weights_fixed', 'file_missing', 'normals_recomputed',
  'outline_normals_recomputed', 'color0_ignored', 'setting_fixed', 'variant_unplaced', 'segment_unmappable', 'eff_target_absent', 'eff_material_other', 'eff_controls_unread',
  'layout_invalid',
] as const;

/** Why a mod setting stayed out of the settings table (mod_settings.Switches.ignored). */
const SETTING_IGNORED: Record<string, string> = labelTable(
  ['unplaced', 'shader_constant', 'no_change'] as const,
  (id) => i18next.t(`features:character.settingIgnored.${id}`),
);

/** The import report's warnings by code (import_outfit, efmi_mod, efmi_geometry): `n` is the file, section or shader after the code. */
const OUTFIT_IMPORT_WARNING: Record<string, (n: string) => string> = {
  ...labelTable(OUTFIT_WARNING_NAMED, (id) => (n: string) => i18next.t(`features:character.outfitWarning.${id}`, { name: n })),
  texture_guessed: (n) => {
    const [file, slot] = n.split('->');
    return i18next.t('features:character.outfitWarning.texture_guessed', { file: file ?? '', slot: slot ?? '' });
  },
  shader_patch_ignored: (n) => {
    const [ini, ...files] = n.split(':');
    return files.length
      ? i18next.t('features:character.outfitWarning.shader_patch_ignored_files', { name: ini ?? '', files: quoted(files) })
      : i18next.t('features:character.outfitWarning.shader_patch_ignored', { name: ini ?? '' });
  },
  shader_textures_ignored: (n) => i18next.t('features:character.outfitWarning.shader_textures_ignored', { files: quoted(n.split(':')) }),
  bones_appended: (n) => i18next.t('features:character.outfitWarning.bones_appended', { name: n.split(':')[0] ?? '' }),
  // `<how>:<name>`: the name may hold colons of its own.
  custom_shader_approximated: (n) => i18next.t('features:character.outfitWarning.custom_shader_approximated', { name: n.split(':').slice(1).join(':') }),
  setting_ignored: (n) => {
    const [name = '', reason = ''] = n.split(':');
    return i18next.t('features:character.outfitWarning.setting_ignored', { name, reason: SETTING_IGNORED[reason] ?? reason });
  },
};

/** One import report warning (`<code>` or `<code>:<name>`) in words; a code this page does not know reads as a general sentence. */
export const outfitImportWarning = (warning: string): string => {
  const at = warning.indexOf(':');
  const words = OUTFIT_IMPORT_WARNING[at < 0 ? warning : warning.slice(0, at)];
  return words ? words(at < 0 ? '' : warning.slice(at + 1)) : i18next.t('features:character.outfitWarning.other');
};
