import { bridgeFailure, failureEntry, failureLine, failureWords, parseFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** character_state.py DOING: the raw activity key in words. */
const DOING: Record<string, string> = labelTable(
  ['sit', 'observe', 'idle', 'short_walk', 'hold_window_edge', 'climb_window_top', 'relax', 'think', 'wait', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`features:character.doing.${id}`),
);

export const doingWord = (key: string | null | undefined): string | null => (key == null ? null : (DOING[key] ?? BEHAVIOR[key] ?? null));

export const doing = (key: string | null | undefined): string | null => doingWord(key) ?? key ?? null;

/** character_state.py `_labels()` codes in words, per attribute. */
const STATE_WORDS: Record<'energy' | 'mood' | 'engagement', Record<string, string>> = {
  energy: labelTable(['lively', 'okay', 'sleepy', 'very_sleepy'] as const, (id) => i18next.t(`features:character.state.energy.${id}`)),
  mood: labelTable(['good', 'low', 'steady'] as const, (id) => i18next.t(`features:character.state.mood.${id}`)),
  engagement: labelTable(['absorbed', 'some', 'idle'] as const, (id) => i18next.t(`features:character.state.engagement.${id}`)),
};

export const stateWord = (attr: keyof typeof STATE_WORDS, code: string): string => STATE_WORDS[attr][code] ?? code;

/** behavior.ticked `chosen` (behavior.py ACTIVITIES). */
const BEHAVIOR: Record<string, string> = labelTable(
  ['idle', 'relax', 'fidget', 'think', 'wait', 'react', 'yawn', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`features:character.behavior.${id}`),
);

export const hostReason = (reason: string | undefined): string => failureLine(parseFailure(reason), 'renderer');

export const hostText = (e: unknown): string =>
  i18next.t(bridgeFailure(e).code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse');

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

/** motion_tool's reason codes for a VMD it did not import. */
const MOTION_IMPORT_REASON: Record<string, string> = labelTable(
  [
    'too_many_actions', 'too_many_media', 'bad_vmd', 'too_long', 'missing_bones', 'busy', 'validate_failed', 'unsupported_format', 'bad_source',
    'no_animation', 'unmapped_skeleton', 'already_imported', 'travels', 'unknown_action', 'not_imported', 'bad_title', 'linked_motion', 'outside_package',
    'bad_zip', 'scan_gone', 'unsupported_character',
  ] as const,
  (id) => i18next.t(`features:character.motionImport.${id}`),
);

/** A motion import failure in words; `internal` shows motion_tool's detail, the only place it says the cause. */
export const motionImportReason = (reason: string, detail: string | undefined): string =>
  MOTION_IMPORT_REASON[reason] ?? (reason === 'internal' && detail ? detail : hostReason(reason));

const MOTION_WARNING: Record<string, string> = labelTable(
  ['bones_filled', 'unmapped_bones', 'expressions_not_applied', 'bone_moves_ignored', 'look_at_ignored', 'fingers_rest', 'other'] as const,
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
  ['not_playable', 'missing', 'unknown_action', 'wrong_character', 'switching', 'releasing', 'busy', 'not_ready', 'not_implemented'] as const,
  (id) => i18next.t(`features:character.playRefused.${id}`),
);

/** Refusals that pass on their own: they warn rather than report an error. */
const PLAY_WAIT = new Set(['switching', 'releasing', 'busy', 'not_ready']);

export const playRefusedSeverity = (code: string): 'warning' | 'danger' => (PLAY_WAIT.has(code) ? 'warning' : 'danger');

export const playStopped = (code: string): boolean => code === 'stopped';
