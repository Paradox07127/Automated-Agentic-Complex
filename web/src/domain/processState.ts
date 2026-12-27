// A process the shell runs and agentd's voice, in one word and one lamp for every page.
import type { RuntimeChildState, RuntimeSnapshot } from '../bridge/runtimeSnapshot';
import i18next from '../i18n';

export type Lamp = 'ok' | 'paused' | 'failed' | 'idle';

const PROCESS = {
  running: ['ok', 'common:status.running'],
  starting: ['idle', 'domain:process.starting'],
  backoff: ['paused', 'domain:process.backoff'],
  port_in_use: ['failed', 'domain:process.portInUse'],
  failed: ['failed', 'domain:process.failed'],
  stopped: ['idle', 'common:status.notRunning'],
} as const satisfies Record<RuntimeChildState, readonly [Lamp, string]>;

export const processState = (state: RuntimeChildState): [Lamp, string] => [PROCESS[state][0], i18next.t(PROCESS[state][1])];

const VOICE_LAMP: Record<RuntimeSnapshot['tts']['state'], Lamp> = { ready: 'ok', probing: 'idle', unknown: 'idle', cold: 'paused', unreachable: 'failed', off: 'idle' };

export function voiceStatus({ state, reason, muted }: RuntimeSnapshot['tts'], label: (state: RuntimeSnapshot['tts']['state'], reason: string | null) => string): [Lamp, string] {
  return muted && reason !== 'plugin_off' ? ['idle', i18next.t('onboarding:voice.textOnly')] : [VOICE_LAMP[state], label(state, reason)];
}
