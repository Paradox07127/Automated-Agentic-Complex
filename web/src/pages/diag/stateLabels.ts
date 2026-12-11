// Words for the causes and tick sources on the state curve.
import i18next from '../../i18n';
import { VALENCE_CAUSES } from '../../features/character/tables';
import { labelTable } from '../../features/labelTable';

const OWN_CAUSES = ['short_walk', 'climb_window_top', 'line'] as const;

/** character_state.py VALENCE keys, plus the causes of her own behaviors. */
export const CAUSES: Record<string, string> = labelTable([...VALENCE_CAUSES, ...OWN_CAUSES], (id) => i18next.t(`features:character.cause.${id}`));

/** Short cause names for marks on the state curve, where the label runs right of the line. */
export const CAUSE_SHORT: Record<string, string> = labelTable([...VALENCE_CAUSES, ...OWN_CAUSES], (id) => i18next.t(`features:character.causeShort.${id}`));

/** Who settled a behavior tick, in lane order. */
export const BEAT_SOURCE = labelTable(['rules', 'hard'] as const, (id) => i18next.t(`features:character.beatSource.${id}`));
