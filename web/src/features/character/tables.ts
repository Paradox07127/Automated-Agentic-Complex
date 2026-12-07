import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** character_state.py VALENCE keys. */
export const VALENCE_CAUSES = ['session_done', 'dispatch_done', 'dispatch_failed', 'task_verified', 'task_failed', 'session_error', 'user_spoke', 'feedback_useful'] as const;

/** Cause names: character_state.py VALENCE keys. */
export const CAUSE_LABELS: Record<string, string> = labelTable(VALENCE_CAUSES, (id) => i18next.t(`features:character.cause.${id}`));

/** Switch stages, in CharacterSwitch's order; a failure stops at one stage with its reason. */
export const SWITCH_STAGES = ['prepare', 'avatar', 'commit'] as const;

/** Stage names on screen. */
export const SWITCH_STAGE_LABELS: Record<(typeof SWITCH_STAGES)[number], string> = labelTable(SWITCH_STAGES, (id) => i18next.t(`features:character.switchStage.${id}`));
