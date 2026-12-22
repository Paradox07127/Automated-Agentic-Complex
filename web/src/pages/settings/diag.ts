// `/diag/state` blocks → what the settings rows show.
import { AgentdCallError } from '../../bridge/agentd';
import { readReasonText, serverFaultText } from '../../domain/errorText';
import { isoToMsOrNull } from '../../domain/units';
import { voiceState, type Voice } from '../../domain/voiceState';
import type { WireDiagHooks, WireVoice } from '../../domain/wire';
import i18next from '../../i18n';
import type { WireDiagSlice } from './wire';

export interface Hook {
  /** null: no settings file, or it could not be read. */
  installed: boolean | null;
  last_at: number | null;
}

export interface DiagView {
  screenshots: { used: number; reserved: number; released: number; limit: number } | null;
  redactions: Array<{ label: string; count: number }> | null;
  hooks: { claude: Hook } | null;
  voice: Voice | null;
  /** The voice's provider and reason; null while `/diag/state` is unread. */
  voiceSource: Pick<WireVoice, 'provider' | 'reason'> | null;
  /** agentd was started without a TTS (provider none, reason not_configured). */
  voiceNone: boolean;
  /** A TTS token is saved; false while `/diag/state` is unread. */
  voiceTokenSet: boolean;
  /** agentd's live mute (config.json, or a spoken「静音」since it started); null while `/diag/state` is unread. */
  muted: boolean | null;
  /** When the running agentd started, epoch ms. */
  agentdStartedAt: number | null;
  /** Today's model use against the daily caps (models/usage.py `today`): priced and estimated USD, every token kind. */
  usage: { usd: number; tokens: number } | null;
  /** Why `/diag/state` could not be read; null once it was, or while it is read. */
  unread: string | null;
}

const hook = (h: WireDiagHooks['claude']): Hook => ({
  installed: h.installed,
  last_at: isoToMsOrNull(h.last_at),
});

/** Why the read failed; a handler error goes by its status, since the route agentd names is an internal name. */
const unreadReason = (e: unknown) =>
  (e instanceof AgentdCallError ? serverFaultText({ status: e.status, code: e.code }) : null) ?? readReasonText(e);

/** `error`: the failed read's error, shown only while no state was read. */
export function diagView(d: WireDiagSlice | null, error: unknown = null): DiagView {
  if (!d) {
    return { screenshots: null, redactions: null, hooks: null, voice: null, voiceSource: null, voiceNone: false, voiceTokenSet: false, muted: null,
      agentdStartedAt: null, usage: null, unread: error == null ? null : unreadReason(error) };
  }
  const { budget } = d;
  const red = budget.redactions;
  const tts = d.connections.tts;
  return {
    screenshots: budget.screenshots,
    redactions: red ? [
      { label: i18next.t('settings:diag.redaction.key'), count: red.key },
      { label: i18next.t('settings:diag.redaction.email'), count: red.email },
      { label: i18next.t('settings:diag.redaction.phone'), count: red.phone },
    ] : null,
    hooks: { claude: hook(d.hooks.claude) },
    voice: voiceState(tts),
    voiceSource: { provider: tts.provider, reason: tts.reason },
    voiceNone: tts.provider === 'none' && tts.reason === 'not_configured',
    voiceTokenSet: tts.token_set,
    muted: d.mouth_voice.muted,
    agentdStartedAt: isoToMsOrNull(d.connections.agentd.started_at),
    usage: budget.model
      ? {
          usd: budget.model.cost_usd + budget.model.estimated_usd,
          tokens: budget.model.input_tokens + budget.model.cache_creation_input_tokens + budget.model.cache_read_input_tokens + budget.model.output_tokens,
        }
      : null,
    unread: null,
  };
}

/** What a row says in place of a block the failed read left out; null when nothing failed. */
export const unreadText = (v: DiagView, block: 'hooks' | 'usage' | 'screenshots') =>
  v.unread == null ? null : i18next.t('settings:diag.unread', { block: i18next.t(`settings:diag.block.${block}`), reason: v.unread });
