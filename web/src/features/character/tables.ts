import i18next from '../../i18n';
import { labelTable } from '../labelTable';

/** character_state.py VALENCE keys. */
export const VALENCE_CAUSES = ['session_done', 'dispatch_done', 'dispatch_failed', 'task_verified', 'task_failed', 'session_error', 'user_spoke', 'feedback_useful'] as const;

/** Cause names: character_state.py VALENCE keys. */
export const CAUSE_LABELS: Record<string, string> = labelTable(VALENCE_CAUSES, (id) => i18next.t(`features:character.cause.${id}`));
