// `avatar.playChain`'s argument and failures.
import { BridgeFailure } from './bridge.ts';
import { SPEEDS } from './character.ts';
import { i18n } from './i18n.ts';
import { isKey, isObject } from './json.ts';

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

/** `failed` is the code whose words the pages show as they are; `unknown_action` has its own there. */
export const chainRejected = (reason: string) => {
  const own = PLAYED_REJECTED.find((r) => r === reason);
  return new BridgeFailure(own === 'unknown_action' ? own : 'failed', i18n.t(own ? `appCommon:motionChain.rejected.${own}` : 'appCommon:motionChain.switching'));
};

/** `play_chain`'s `ack` error: `timeout` and other refusals are `failed`, `unsupported` is `not_implemented`. */
export function chainRefused(reason: string): BridgeFailure {
  if (reason === 'unsupported') return new BridgeFailure('not_implemented', i18n.t('appCommon:motionChain.unsupported'));
  if (reason === 'timeout') return new BridgeFailure('failed', i18n.t('appCommon:motionChain.timeout'));
  if (reason === 'disconnected') return new BridgeFailure('failed', i18n.t('appCommon:motionChain.disconnected'));
  return new BridgeFailure('failed', i18n.t(reason === 'invalid' ? 'appCommon:motionChain.invalid' : 'appCommon:motionChain.notSaved'));
}
