import i18next from '../../i18n';
import { labelTable } from '../../features/labelTable';

/** motion_tool mmd-scan's reasons for a file of the project it left out. */
export const MMD_IGNORED_REASON: Record<string, string> = labelTable(['not_motion', 'not_dancer', 'no_keys', 'bad_vmd', 'vmd_incomplete', 'vmd_old', 'bad_stage', 'bad_lyrics', 'bad_zip', 'zip_locked', 'other_archive', 'disk_full'] as const, (id) => i18next.t(`features:character.mmdIgnored.${id}`));
