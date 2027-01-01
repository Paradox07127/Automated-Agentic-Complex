import { failureLine, parseFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

export const hostReason = (reason: string | undefined): string => failureLine(parseFailure(reason), 'renderer');

/** What an MMD dance may come with and no import reads (motion/zip_import.py UNREAD), with what to do about it. */
export const MMD_UNREAD: Record<string, string> = labelTable(['light', 'pmd', 'x_file', 'ogg'] as const, (id) => i18next.t(`features:character.mmdIgnored.${id}`));

/** motion_tool's reason codes for a VMD it did not import. */
const MOTION_IMPORT_REASON: Record<string, string> = labelTable(
  [
    'too_many_actions', 'too_many_media', 'bad_vmd', 'vmd_incomplete', 'vmd_old', 'no_body', 'bad_stage', 'no_stage', 'bad_lyrics', 'too_many_files',
    'music_unreadable', 'music_format', 'music_too_large', 'music_decoder', 'too_long', 'missing_bones', 'busy', 'validate_failed', 'unsupported_format', 'bad_source',
    'no_animation', 'unmapped_skeleton', 'already_imported', 'unknown_action', 'not_imported', 'bad_title', 'outside_package',
    'bad_zip', 'zip_locked', 'disk_full', 'scan_gone', 'unsupported_character',
  ] as const,
  (id) => i18next.t(`features:character.motionImport.${id}`),
);

/** A motion import failure in words; `internal` shows motion_tool's detail, the only place it says the cause, `failed` the shell's sentence. */
export const motionImportReason = (reason: string, detail: string | undefined): string =>
  MOTION_IMPORT_REASON[reason] ?? MMD_UNREAD[reason] ?? ((reason === 'internal' || reason === 'failed') && detail ? detail : hostReason(reason));

/** The tool's own text of a failure, without its code in front; undefined where `text`, the failure in words, says it already. */
export const rawReason = (reason: string, detail: string | undefined, text: string): string | undefined => {
  const raw = detail?.replace(`${reason}: `, '').trim();
  return raw && !text.includes(raw) ? raw : undefined;
};

const MOTION_WARNING: Record<string, string> = labelTable(
  ['expressions_not_applied', 'vmd_tail', 'bone_moves_ignored', 'fingers_rest', 'other'] as const,
  (id) => i18next.t(`features:character.motionWarning.${id}`),
);
const MOTION_WARNING_AS: Record<string, string> = { scale_ignored: 'bone_moves_ignored', translation_ignored: 'bone_moves_ignored' };

export const quoted = (names: readonly string[]) => i18next.t('features:character.quoted', { names: names.join(i18next.t('features:character.quoteJoin')) });

/** An import report's warnings (motion_import: `code` or `code: names`) in words, each once. */
export const motionWarnings = (warnings: readonly string[]): string[] => [
  ...new Set(warnings.map((w) => {
    const code = w.split(':')[0]!;
    return MOTION_WARNING[MOTION_WARNING_AS[code] ?? code] ?? MOTION_WARNING.other!;
  })),
];

const MOTION_FORMAT: Record<string, string> = { vmd: 'VMD', bvh: 'BVH', gltf: 'glTF', vrma: 'VRMA', fbx: 'FBX' };

export const motionFormatLabel = (format: string): string =>
  format === 'generated' ? i18next.t('features:character.generatedFormat') : MOTION_FORMAT[format] ?? format.toUpperCase();

export const PLAY_REFUSED: Record<string, string> = labelTable(
  ['not_playable', 'missing', 'unknown_action', 'wrong_character', 'switching', 'busy', 'not_ready', 'not_implemented', 'no_room'] as const,
  (id) => i18next.t(`features:character.playRefused.${id}`),
);

/** Refusals that pass on their own: they warn rather than report an error. */
const PLAY_WAIT = new Set(['switching', 'busy', 'not_ready', 'no_room']);

export const playRefusedSeverity = (code: string): 'warning' | 'danger' => (PLAY_WAIT.has(code) ? 'warning' : 'danger');

export const playStopped = (code: string): boolean => code === 'stopped';
