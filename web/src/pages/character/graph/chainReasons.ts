import i18next from '../../../i18n';
import { shellReason } from '../../../domain/errorText';

const REASON_CODES = [
  'stale',
  'unknown_clip',
  'unknown_chain',
  'bad_index',
  'bad_hold',
  'source_return',
  'cycle',
  'no_return',
  'stance_breaks',
  'chain_key_lost',
  'pool_pose_unmeasured',
  'pool_start_family_unbridged',
  'pool_chain_end_off_base',
  'game_clip',
  'held_reentry',
  'variant_return',
  'resting_loop',
] as const;
type ReasonCode = (typeof REASON_CODES)[number];
const isReason = (code: string): code is ReasonCode => (REASON_CODES as readonly string[]).includes(code);

const reasonOf = (code: ReasonCode, x = '', y = '') => i18next.t(`motions:reasons.${code}`, { x, y });

function reasonText(reason: string, nameOf: (clip: string) => string): string {
  const at = reason.indexOf(':');
  const code = at < 0 ? reason : reason.slice(0, at);
  const [x = '', y = ''] = at < 0 ? [] : reason.slice(at + 1).split('>').map(nameOf);
  return isReason(code) ? reasonOf(code, x, y) : reason;
}

/** A change that was not kept, in words: each reason the pack gave, else what the failure says. */
export function editFailure(e: unknown, nameOf: (clip: string) => string): string {
  const { code = '', detail = '' } = e as { code?: string; detail?: string };
  if (code === 'chain_refused') return (JSON.parse(detail) as Array<{ reason: string }>).map((p) => reasonText(p.reason, nameOf)).join('\n');
  return code === 'stale' ? reasonOf(code) : code === 'character_changed' ? i18next.t('motions:settings.characterChanged') : shellReason(e);
}
