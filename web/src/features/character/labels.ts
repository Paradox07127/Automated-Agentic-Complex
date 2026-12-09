// Words for the backend keys this page shows.
import { failureEntry, failureLine, parseFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';
import { VALENCE_CAUSES } from './tables';

const OWN_CAUSES = ['short_walk', 'climb_window_top', 'line'] as const;

/** character_state.py VALENCE keys, plus the causes of her own behaviors. */
export const CAUSES: Record<string, string> = labelTable([...VALENCE_CAUSES, ...OWN_CAUSES], (id) => i18next.t(`features:character.cause.${id}`));

/** Short cause names for marks on the state curve, where the label runs right of the line. */
export const CAUSE_SHORT: Record<string, string> = labelTable([...VALENCE_CAUSES, ...OWN_CAUSES], (id) => i18next.t(`features:character.causeShort.${id}`));

/** character_state.py DOING: the raw activity key in words. */
const DOING: Record<string, string> = labelTable(
  ['sit', 'observe', 'idle', 'short_walk', 'hold_window_edge', 'climb_window_top', 'relax', 'think', 'wait', 'sleep'] as const,
  (id) => i18next.t(`features:character.doing.${id}`),
);

export const doing = (key: string | null): string | null => (key == null ? null : (DOING[key] ?? key));

/** character_state.py `_labels()` codes in words, per attribute. */
const STATE_WORDS: Record<'energy' | 'mood' | 'engagement', Record<string, string>> = {
  energy: labelTable(['lively', 'okay', 'sleepy', 'very_sleepy'] as const, (id) => i18next.t(`features:character.state.energy.${id}`)),
  mood: labelTable(['good', 'low', 'steady'] as const, (id) => i18next.t(`features:character.state.mood.${id}`)),
  engagement: labelTable(['absorbed', 'some', 'idle'] as const, (id) => i18next.t(`features:character.state.engagement.${id}`)),
};

export const stateWord = (attr: keyof typeof STATE_WORDS, code: string): string => STATE_WORDS[attr][code] ?? code;

/** Action section names and notes. */
export const SECTIONS: Record<string, { name: string; note: string }> = labelTable(['talk', 'react', 'idle', 'move', 'touch', 'battle'] as const, (id) => ({
  name: i18next.t(`features:character.section.${id}.name`),
  note: i18next.t(`features:character.section.${id}.note`),
}));

/** behavior.ticked `chosen` (behavior.py ACTIVITIES). */
export const BEHAVIOR: Record<string, string> = labelTable(
  ['idle', 'relax', 'fidget', 'think', 'wait', 'react', 'yawn', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`features:character.behavior.${id}`),
);

/** Who settled a behavior tick, in lane order. */
export const BEAT_SOURCE = labelTable(['rules', 'hard'] as const, (id) => i18next.t(`features:character.beatSource.${id}`));

/** A host reason (`<code>` or `<code>: <detail>`) in words from the shared failure table; a code it lacks reads as the
 *  renderer not finishing, with the code. */
export const hostReason = (reason: string | undefined): string => failureLine(parseFailure(reason), 'renderer');

/** motion_tool's reason codes for a VMD it did not import. */
const MOTION_IMPORT_REASON: Record<string, string> = labelTable(
  [
    'too_many_actions', 'too_many_media', 'bad_vmd', 'too_long', 'missing_bones', 'busy', 'validate_failed', 'unsupported_format', 'bad_source',
    'no_animation', 'unmapped_skeleton', 'already_imported', 'unknown_action', 'not_imported', 'bad_title', 'linked_motion', 'outside_package',
    'bad_zip', 'scan_gone',
  ] as const,
  (id) => i18next.t(`features:character.motionImport.${id}`),
);

/** motion_tool mmd-scan's reasons for a file of the project it left out. */
export const MMD_IGNORED_REASON: Record<string, string> = labelTable(['not_motion', 'no_keys', 'bad_vmd'] as const, (id) => i18next.t(`features:character.mmdIgnored.${id}`));

/** A motion import failure in words; `internal` shows motion_tool's detail, the only place it says the cause. */
export const motionImportReason = (reason: string, detail: string | undefined): string =>
  MOTION_IMPORT_REASON[reason] ?? (reason === 'internal' && detail ? detail : hostReason(reason));

/** outfit_tool's reason codes (IMPORT_REASONS and its own) for an EFMI mod it did not import or an appearance it did not remove. */
export const OUTFIT_IMPORT_REASON: Record<string, string> = labelTable(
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
export const outfitImportUnknown = (): string => i18next.t('features:character.outfitImportUnknown');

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
  return own ?? (failureEntry(reason) ? hostReason(reason) : outfitImportUnknown());
};

/** Names in the display language's quotes, one after another: 「a」「b」. */
const quoted = (names: readonly string[]) => i18next.t('features:character.quoted', { names: names.join(i18next.t('features:character.quoteJoin')) });

const OUTFIT_WARNING_NAMED = [
  'texture_unbound', 'texture_unsupported', 'external_namespace', 'needs_mips', 'format_tag', 'geometry_not_applied', 'stale_hash', 'stream_only_ignored',
  'custom_shader_ignored', 'shapekey_ignored', 'morph_ignored', 'weights_renormalized', 'zero_weights_fixed', 'file_missing', 'normals_recomputed',
  'outline_normals_recomputed', 'color0_ignored', 'setting_fixed', 'variant_unplaced', 'segment_unmappable', 'eff_target_absent', 'eff_material_other',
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
  setting_ignored: (n) => {
    const [name = '', reason = ''] = n.split(':');
    return i18next.t('features:character.outfitWarning.setting_ignored', { name, reason: SETTING_IGNORED[reason] ?? reason });
  },
};

/** One import report warning (`<code>` or `<code>:<name>`) in words; a code this page does not know stays as it came. */
export const outfitImportWarning = (warning: string): string => {
  const at = warning.indexOf(':');
  const words = OUTFIT_IMPORT_WARNING[at < 0 ? warning : warning.slice(0, at)];
  return words ? words(at < 0 ? '' : warning.slice(at + 1)) : warning;
};

/** motion_tool's format code as written on screen. */
const MOTION_FORMAT: Record<string, string> = { vmd: 'VMD', bvh: 'BVH', gltf: 'glTF', vrma: 'VRMA', fbx: 'FBX' };

export const motionFormatLabel = (format: string): string =>
  format === 'generated' ? i18next.t('features:character.generatedFormat') : MOTION_FORMAT[format] ?? format.toUpperCase();

/** Why the host refused to play an action. */
export const PLAY_REFUSED: Record<string, string> = labelTable(
  ['not_playable', 'missing', 'unknown_action', 'wrong_character', 'switching', 'releasing', 'busy', 'not_ready', 'not_implemented'] as const,
  (id) => i18next.t(`features:character.playRefused.${id}`),
);

/** Refusals that pass on their own: they warn rather than report an error. */
const PLAY_WAIT = new Set(['switching', 'releasing', 'busy', 'not_ready']);

export const playRefusedSeverity = (code: string): 'warning' | 'danger' => (PLAY_WAIT.has(code) ? 'warning' : 'danger');

/** Why the host changed a switch back after a save. */
export const ADJUSTED: Record<string, string> = labelTable(['required', 'missing', 'last_in_section'] as const, (id) => i18next.t(`features:character.adjusted.${id}`));
