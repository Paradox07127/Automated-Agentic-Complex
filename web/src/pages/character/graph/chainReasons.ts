import i18next from '../../../i18n';
import { shellReason } from '../../../domain/errorText';
import { shortName } from './graph';

const REASON_CODES = [
  'bad_proposal',
  'stale',
  'bad_edit',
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
  'held_exit',
  'held_reentry',
  'variant_return',
  'resting_loop',
] as const;
type ReasonCode = (typeof REASON_CODES)[number];
const isReason = (code: string): code is ReasonCode => (REASON_CODES as readonly string[]).includes(code);

const reasonOf = (code: ReasonCode, x = '', y = '') => i18next.t(`motions:reasons.${code}`, { x, y });

function reasonText(reason: string): string {
  const at = reason.indexOf(':');
  const code = at < 0 ? reason : reason.slice(0, at);
  const [x = '', y = ''] = at < 0 ? [] : reason.slice(at + 1).split('>');
  return isReason(code) ? reasonOf(code, shortName(x), shortName(y)) : reason;
}

const FAILURES = ['busy', 'validate_failed', 'invalid_args', 'not_implemented'] as const;
const failureOf = (code: string): string | undefined =>
  code === 'stale' || code === 'bad_proposal'
    ? reasonOf(code)
    : (FAILURES as readonly string[]).includes(code)
      ? i18next.t(`motions:failures.${code as (typeof FAILURES)[number]}`)
      : undefined;

/** A refused or failed chain edit in words: each reason the pack gave, else what the failure says. */
export function chainFailure(e: unknown): string {
  const { code = '', detail = '' } = e as { code?: string; detail?: string };
  if (code === 'chain_refused') return (JSON.parse(detail) as Array<{ reason: string }>).map((p) => reasonText(p.reason)).join('\n');
  return failureOf(code) ?? shellReason(e);
}
