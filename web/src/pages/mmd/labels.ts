import i18next from '../../i18n';
import { labelTable } from '../../features/labelTable';

/** motion_tool mmd-scan's reasons for a file of the project it left out. */
export const MMD_IGNORED_REASON: Record<string, string> = labelTable(['not_motion', 'no_keys', 'bad_vmd'] as const, (id) => i18next.t(`features:character.mmdIgnored.${id}`));
