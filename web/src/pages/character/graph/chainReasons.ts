// motion_tool `chain` problem reasons and `avatar.motionChain.apply` refusals, in Chinese.
import type { ChainProblem } from '../../../bridge';
import i18next from '../../../i18n';
import { shellFailure } from '../labels';
import { shortName } from './graph';

const REASON_CODES = [
  'bad_proposal',
  'stale',
  'bad_edit',
  'unknown_clip',
  'unknown_chain',
  'bad_index',
  'bad_hold',
  'bad_blend',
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

/** Reason code → its text; `x` is the clip after the colon, `y` the second clip of `<a>><b>`. */
const reasonOf = (code: ReasonCode, x = '', y = '') => i18next.t(`motions:reasons.${code}`, { x, y });

/** A problem's reason in Chinese; an unknown code stays as it is. */
export function reasonText(reason: string): string {
  const at = reason.indexOf(':');
  const code = at < 0 ? reason : reason.slice(0, at);
  const [x = '', y = ''] = at < 0 ? [] : reason.slice(at + 1).split('>');
  return isReason(code) ? reasonOf(code, shortName(x), shortName(y)) : reason;
}

/** `avatar.motionChain.*` rejection codes other than the ones that carry problems. */
const FAILURES = ['chain_refused', 'busy', 'validate_failed', 'invalid_args', 'not_implemented'] as const;
const failureOf = (code: string): string | undefined =>
  code === 'stale' || code === 'bad_proposal'
    ? reasonOf(code)
    : (FAILURES as readonly string[]).includes(code)
      ? i18next.t(`motions:failures.${code as (typeof FAILURES)[number]}`)
      : undefined;

/** The text of a failed check or apply and the problems its detail carries (`stale`, `bad_proposal`, `chain_refused`). */
export function chainFailure(e: unknown): { text: string; problems: ChainProblem[] } {
  const { code = '', detail } = (e ?? {}) as { code?: string; detail?: string };
  let problems: ChainProblem[] = [];
  if (['stale', 'bad_proposal', 'chain_refused'].includes(code)) {
    try {
      const parsed: unknown = JSON.parse(detail ?? '');
      // The failure text already says `stale` and `bad_proposal`.
      if (Array.isArray(parsed)) problems = (parsed as ChainProblem[]).filter((p) => p.reason !== code);
    } catch {
      // Not JSON: an unreadable proposal's detail is plain text.
    }
  }
  return { text: failureOf(code) ?? shellFailure(e), problems };
}
