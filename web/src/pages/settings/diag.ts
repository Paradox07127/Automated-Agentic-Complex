// `/diag/state` blocks → what the settings rows show. Each block is optional: an older agentd may lack one.
import { isoToMsOrNull } from '../../domain/units';
import { voiceBaseOffer, voiceState, type Voice } from '../../domain/voiceState';
import type { WireVoice } from '../../domain/wire';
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
  /** The voice's provider and reason; null when agentd sends no provider. */
  voiceSource: Pick<WireVoice, 'provider' | 'reason'> | null;
  /** agentd was started without a TTS (provider none, reason not_configured). */
  voiceNone: boolean;
  /** A TTS token is saved; false when not reported. */
  voiceTokenSet: boolean;
  /** The built-in engine's base model share on disk while it downloads; null otherwise. */
  voiceBase: number | null;
  /** What the built-in engine's absent base model's download takes (voiceBaseOffer); null unless it is absent. */
  voiceBaseAsk: string | null;
  /** agentd's live mute (config.json, or a spoken「静音」since it started); null when not reported. */
  muted: boolean | null;
  /** When the running agentd started, epoch ms. */
  agentdStartedAt: number | null;
  /** Today's model use against the daily caps (models/usage.py `today`): priced and estimated USD, every token kind. */
  usage: { usd: number; tokens: number } | null;
}

const hook = (h: { installed: boolean | null; last_at: string | null } | undefined): Hook => ({
  installed: h?.installed ?? null,
  last_at: typeof h?.last_at === 'string' ? isoToMsOrNull(h.last_at) : null,
});

export function diagView(d: WireDiagSlice | null): DiagView {
  const budget = d?.budget;
  const red = budget?.redactions;
  const tts = d?.connections?.tts;
  const voice = tts ? voiceState(tts) : null;
  return {
    screenshots: budget?.screenshots ?? null,
    redactions: red && typeof red.key === 'number' ? [
      { label: i18next.t('settings:diag.redaction.key'), count: red.key },
      { label: i18next.t('settings:diag.redaction.email'), count: red.email },
      { label: i18next.t('settings:diag.redaction.phone'), count: red.phone },
    ] : null,
    hooks: d?.hooks && 'claude' in d.hooks ? { claude: hook(d.hooks.claude) } : null,
    voice,
    voiceSource: tts?.provider ? { provider: tts.provider, reason: tts.reason ?? null } : null,
    voiceNone: tts?.provider === 'none' && tts.reason === 'not_configured',
    voiceTokenSet: tts?.token_set === true,
    voiceBase: tts?.reason === 'base_downloading' ? (tts.fraction ?? 0) : null,
    voiceBaseAsk: tts?.reason === 'base_absent' ? voiceBaseOffer(tts.bytes_total ?? 0, tts.sources ?? []) : null,
    muted: typeof d?.mouth_voice?.muted === 'boolean' ? d.mouth_voice.muted : null,
    agentdStartedAt: typeof d?.connections?.agentd?.started_at === 'string' ? isoToMsOrNull(d.connections.agentd.started_at) : null,
    usage: budget?.model
      ? {
          usd: budget.model.cost_usd + (budget.model.estimated_usd ?? 0),
          tokens: budget.model.input_tokens + budget.model.cache_creation_input_tokens + budget.model.cache_read_input_tokens + budget.model.output_tokens,
        }
      : null,
  };
}
