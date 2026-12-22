// Words for the backend keys this page shows.
import { failureLine, parseFailure } from '../../domain/errorText';
import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** character_state.py DOING: the raw activity key in words. */
const DOING: Record<string, string> = labelTable(
  ['sit', 'observe', 'idle', 'short_walk', 'hold_window_edge', 'climb_window_top', 'relax', 'think', 'wait', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`features:character.doing.${id}`),
);

/** A body activity (character_state.py DOING, else behavior.py ACTIVITIES) in words; null for an unknown key. */
export const doingWord = (key: string | null | undefined): string | null => (key == null ? null : (DOING[key] ?? BEHAVIOR[key] ?? null));

/** doingWord, with an unknown key as is. */
export const doing = (key: string | null | undefined): string | null => (key == null ? null : (doingWord(key) ?? key));

/** character_state.py `_labels()` codes in words, per attribute. */
const STATE_WORDS: Record<'energy' | 'mood' | 'engagement', Record<string, string>> = {
  energy: labelTable(['lively', 'okay', 'sleepy', 'very_sleepy'] as const, (id) => i18next.t(`features:character.state.energy.${id}`)),
  mood: labelTable(['good', 'low', 'steady'] as const, (id) => i18next.t(`features:character.state.mood.${id}`)),
  engagement: labelTable(['absorbed', 'some', 'idle'] as const, (id) => i18next.t(`features:character.state.engagement.${id}`)),
};

export const stateWord = (attr: keyof typeof STATE_WORDS, code: string): string => STATE_WORDS[attr][code] ?? code;

/** behavior.ticked `chosen` (behavior.py ACTIVITIES). */
export const BEHAVIOR: Record<string, string> = labelTable(
  ['idle', 'relax', 'fidget', 'think', 'wait', 'react', 'yawn', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`features:character.behavior.${id}`),
);

/** A host reason (`<code>` or `<code>: <detail>`) in words from the shared failure table; a code it lacks reads as the
 *  renderer not finishing, with the code. */
export const hostReason = (reason: string | undefined): string => failureLine(parseFailure(reason), 'renderer');

/** A rejected host call in words: the host lacks the op, or the renderer did not answer. */
export const hostText = (e: unknown): string =>
  i18next.t((e as { code?: string } | null)?.code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse');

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

/** The shell's answer to a play the user stopped while it waited for the renderer: no refusal, nothing to report. */
export const playStopped = (code: string): boolean => code === 'stopped';
