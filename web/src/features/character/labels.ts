import { failureLine, parseFailure, shellReason } from '../../domain/errorText';
import type { WireDiagState } from '../../domain/wire';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** What she does in words: a behavior's type, `window_top` for a seat on a window, or her activity (motion/chooser.py). */
const DOING: Record<string, string> = labelTable(
  ['sit', 'observe', 'idle', 'short_walk', 'window_top', 'relax', 'think', 'wait', 'sleep', 'fly', 'guard', 'fidget', 'react', 'yawn'] as const,
  (id) => i18next.t(`features:character.doing.${id}`),
);

const doingWord = (key: string | null): string | null => (key == null ? null : (DOING[key] ?? null));

/** What her body does now, in words; null where there is no word for it, as for a dance or motion the user plays. */
export function bodyDoing({ behavior, body }: WireDiagState): string | null {
  if (behavior.body_state?.holder === 'user') return null;
  const run = behavior.running[0];
  const onWindow = run?.type === 'sit' && (run.target as { kind: string } | null)?.kind === 'window';
  return doingWord(onWindow ? 'window_top' : run?.type ?? body.activity);
}

export const hostReason = (reason: string | undefined): string => failureLine(parseFailure(reason), 'renderer');

export const hostText = shellReason;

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
  MOTION_IMPORT_REASON[reason] ?? ((reason === 'internal' || reason === 'failed') && detail ? detail : hostReason(reason));

/** The tool's own text of a failure, without its code in front; undefined where `text`, the failure in words, says it already. */
export const rawReason = (reason: string, detail: string | undefined, text: string): string | undefined => {
  const raw = detail?.replace(`${reason}: `, '').trim();
  return raw && !text.includes(raw) ? raw : undefined;
};

const MOTION_WARNING: Record<string, string> = labelTable(
  ['bones_filled', 'unmapped_bones', 'expressions_not_applied', 'face_budget', 'vmd_tail', 'bone_moves_ignored', 'look_at_ignored', 'fingers_rest', 'other'] as const,
  (id) => i18next.t(`features:character.motionWarning.${id}`),
);
const MOTION_WARNING_AS: Record<string, string> = {
  synthesized_bones: 'bones_filled', shoulder_synthesized: 'bones_filled', hand_tip_synthesized: 'bones_filled', toe_synthesized: 'bones_filled',
  scale_ignored: 'bone_moves_ignored', translation_ignored: 'bone_moves_ignored', expression_clamped: 'expressions_not_applied',
};

export const quoted = (names: readonly string[]) => i18next.t('features:character.quoted', { names: names.join(i18next.t('features:character.quoteJoin')) });

const UNUSED_FILE = 'ignored_file:';

/** An import report's warnings (motion_import: `code` or `code: names`) in words, each once; the files not used in one sentence. */
export const motionWarnings = (warnings: readonly string[]): string[] => {
  const unused = warnings.filter((w) => w.startsWith(UNUSED_FILE)).map((w) => w.slice(UNUSED_FILE.length).trim());
  const files = quoted(unused.slice(0, 3)) + (unused.length > 3 ? '…' : '');
  return [
    ...new Set(warnings.filter((w) => !w.startsWith(UNUSED_FILE)).map((w) => {
      const code = w.split(':')[0]!;
      return MOTION_WARNING[MOTION_WARNING_AS[code] ?? code] ?? MOTION_WARNING.other!;
    })),
    ...(unused.length > 0 ? [i18next.t('features:character.motionWarning.ignored_file', { count: unused.length, files })] : []),
  ];
};

const MOTION_FORMAT: Record<string, string> = { vmd: 'VMD', bvh: 'BVH', gltf: 'glTF', vrma: 'VRMA', fbx: 'FBX' };

export const motionFormatLabel = (format: string): string =>
  format === 'generated' ? i18next.t('features:character.generatedFormat') : MOTION_FORMAT[format] ?? format.toUpperCase();

export const PLAY_REFUSED: Record<string, string> = labelTable(
  ['not_playable', 'missing', 'unknown_action', 'wrong_character', 'switching', 'releasing', 'busy', 'not_ready', 'not_implemented', 'no_room'] as const,
  (id) => i18next.t(`features:character.playRefused.${id}`),
);

/** Refusals that pass on their own: they warn rather than report an error. */
const PLAY_WAIT = new Set(['switching', 'releasing', 'busy', 'not_ready', 'no_room']);

export const playRefusedSeverity = (code: string): 'warning' | 'danger' => (PLAY_WAIT.has(code) ? 'warning' : 'danger');

export const playStopped = (code: string): boolean => code === 'stopped';
