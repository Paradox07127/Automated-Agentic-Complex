// `avatar.motionChain.*`: motion_tool `chain` (C9) on a structure proposal, and `avatar.playChain`'s argument and failures.
import { BridgeFailure } from './bridge.ts';
import { SPEEDS, toolFailure } from './character.ts';
import { i18n } from './i18n.ts';
import { isKey, isObject, parseJson } from './json.ts';

/** motion_tool's arguments for `chain`: `check` only checks the proposal, else it rebuilds the installed pack with it. */
export function chainArgs(library: string, character: string, proposal: string, check: boolean): string[] {
  return ['chain', '--library', library, '--character', character, '--proposal', proposal, ...(check ? ['--check'] : [])];
}

/** The failure reasons `chain` prints; any other failure is `internal`. */
const CHAIN_REASONS = new Set(['stale', 'bad_proposal', 'chain_refused', 'validate_failed', 'busy', 'internal']);

/** The tool's stderr, whose last line is the failure JSON except after a usage error or a crash. */
export function chainFailure(stderr: string): BridgeFailure {
  const failure = toolFailure(stderr, CHAIN_REASONS);
  return new BridgeFailure(failure.reason, failure.detail);
}

/** The tool's reply: a check's `{ok, problems, graph_changes}`, an apply's `{ok: true, character, version}`. A BridgeFailure
 *  for a line that is not JSON, since the caller answers any other error `failed`. */
export function chainReply(line: string, check: boolean): Record<string, unknown> {
  const reply = parseJson(line);
  if (!isObject(reply) || (!check && reply.ok !== true)) throw new BridgeFailure('internal', `motion_tool printed no result: ${line}`);
  return reply;
}

/** `avatar.playChain`'s argument: a chain key of 1–128 bytes and speed 0.5, 1 or 2, 1 when absent. */
export function playChainArg(value: unknown): { start: string; speed: number } {
  const speed = isObject(value) ? (value.speed === undefined ? 1 : value.speed) : null;
  if (!isObject(value) || !isKey(value.start) || typeof speed !== 'number' || !SPEEDS.includes(speed)) {
    throw new BridgeFailure('invalid_args', '{start, speed? 0.5, 1 or 2}');
  }
  return { start: value.start, speed };
}

/** The `play_chain` rejections with a text of their own. */
const PLAYED_REJECTED = ['missing', 'unknown_action', 'not_playable', 'busy'] as const;

/** `action_played` `rejected` takes its reason as the code. */
export const chainRejected = (reason: string) => {
  const own = PLAYED_REJECTED.find((r) => r === reason);
  return new BridgeFailure(reason, i18n.t(own ? `appCommon:motionChain.rejected.${own}` : 'appCommon:motionChain.switching'));
};

/** `play_chain`'s `ack` error: `timeout` and other refusals are `failed`, `unsupported` is `not_implemented`. */
export function chainRefused(reason: string): BridgeFailure {
  if (reason === 'unsupported') return new BridgeFailure('not_implemented', i18n.t('appCommon:motionChain.unsupported'));
  if (reason === 'timeout') return new BridgeFailure('failed', i18n.t('appCommon:motionChain.timeout'));
  if (reason === 'disconnected') return new BridgeFailure('failed', i18n.t('appCommon:motionChain.disconnected'));
  return new BridgeFailure('failed', i18n.t(reason === 'invalid' ? 'appCommon:motionChain.invalid' : 'appCommon:motionChain.notSaved'));
}
