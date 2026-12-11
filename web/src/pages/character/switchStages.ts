import i18next from '../../i18n';
import { labelTable } from '../../features/labelTable';

/** Switch stages, in CharacterSwitch's order; a failure stops at one stage with its reason. */
export const SWITCH_STAGES = ['prepare', 'avatar', 'commit'] as const;

/** Stage names on screen. */
export const SWITCH_STAGE_LABELS: Record<(typeof SWITCH_STAGES)[number], string> = labelTable(SWITCH_STAGES, (id) => i18next.t(`features:character.switchStage.${id}`));
