import i18next from '../../i18n';
import { bridgeFailure, failureEntry } from '../../domain/errorText';
import { hostReason } from '../../features/character/labels';
import { labelTable } from '../../features/labelTable';

/** motion_tool mmd-scan's reasons for a file of the project it left out. */
export const MMD_IGNORED_REASON: Record<string, string> = labelTable(['not_motion', 'no_keys', 'bad_vmd'] as const, (id) => i18next.t(`features:character.mmdIgnored.${id}`));

/** A rejected shell call in words: the host lacks the op or has a known code; else the cause is unknown, and the error
 *  (`failed`'s detail can be a raw exception) goes to the console as it came. */
export function refusal(e: unknown): string {
  const { code } = bridgeFailure(e);
  if (code === 'not_implemented') return i18next.t('features:character.notSupported');
  if (code && failureEntry(code)) return hostReason(code);
  console.error('shell op failed', e);
  return i18next.t('mmd:page.unknownReason');
}
