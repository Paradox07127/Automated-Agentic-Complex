// agentd shapes the settings page reads that the shared wire layer does not carry.
import type { WireDiagBudget, WireDiagConnections, WireDiagGate, WireDiagHooks, WireDiagVoice } from '../../domain/wire';

export type ModelProvider = 'anthropic' | 'chatgpt' | 'openai' | 'compatible' | 'deepseek' | 'xai' | 'pi_catalog';

/** pi_config.py THINKING_LEVELS: the Pi SDK's thinking levels. */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** model_backends.py public(): one saved connection per provider; the key itself never comes back. */
export interface WireBackendConfig {
  model: string;
  /** Absent for `compatible`, whose address is the shell's `services.llm`. */
  base_url?: string;
  has_key: boolean;
  max_output_tokens: number;
  reasoning_effort?: '' | ThinkingLevel;
  /** `compatible` only: the model Pi registers for it. */
  supports_images?: boolean;
  context_window?: number;
  reasoning?: boolean;
  /** `pi_catalog` only: the provider in Pi's catalog; `has_key` is that provider's own key. */
  pi_provider?: string;
}

/** model_auth.py ChatGPTAuth.state(). */
export interface WireChatgpt {
  active: string | null;
  pending: boolean;
  error: string | null;
  profiles: Array<{ id: string; email: string; connected: boolean; sharing: boolean }>;
}

/** GET and POST /model/settings (model_backends.py public(), server.py adds mouth_ready on GET): pi's credentials; `provider` and its `model` are pi's default connection. */
export interface WireModelSettings {
  provider: ModelProvider;
  backends: Record<ModelProvider, WireBackendConfig>;
  chatgpt: WireChatgpt;
  error: string | null;
  mouth_ready?: boolean;
  /** `provider`'s new address dropped the key saved for the old one; an older agentd sends it on POST only. */
  key_cleared?: boolean;
}

/** POST /model/test: `provider`, `tokens` and `cost_usd` are null off Pi, and `cost_usd` also on an unpriced connection. */
export interface WireModelTest {
  ok: boolean;
  kernel: string;
  provider: string | null;
  model: string;
  elapsed_ms: number;
  tokens: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } | null;
  cost_usd: number | null;
  /** The context window the local model's server holds the model with now; null when it is not such a server or cannot be read. */
  served_context_window: number | null;
}

/** One `/model/catalog` model; the capabilities are null in a compatible API's or ChatGPT's own list. */
export interface WireCatalogModel {
  id: string;
  name: string;
  context_window: number | null;
  max_tokens: number | null;
  input: Array<'text' | 'image'> | null;
  reasoning: boolean | null;
  thinking_levels: ThinkingLevel[] | null;
  priced: boolean | null;
}

/** POST /model/catalog: Pi's offline catalog for its services (`providers`: the ones a key reaches), else the service's own list and no providers. */
export interface WireCatalog {
  providers: Array<{ id: string; name: string }>;
  models: WireCatalogModel[];
}

/** GET /agent/scopes rows (workspace.py create_scope / get_scope); times are epoch seconds. */
export interface WireScope {
  scope_id: string;
  revision: number;
  roots: Array<{ path: string }>;
  /** Files dragged onto her, each readable alone; older grants have none. */
  files?: Array<{ path: string; directory: string }>;
  output: { path: string };
  created_at: number;
  /** Null: in force until revoked (an added folder). */
  expires_at: number | null;
  revoked: boolean;
}

/** In force: not revoked, and not past its expiry when it has one. */
export const scopeLive = (s: WireScope, nowMs: number) => !s.revoked && (s.expires_at === null || s.expires_at * 1000 > nowMs);

/** The `/diag/state` blocks this page reads; the diag stream's `state` event carries the same object. */
export interface WireDiagSlice {
  gate: WireDiagGate;
  budget: WireDiagBudget;
  hooks: WireDiagHooks;
  connections: WireDiagConnections;
  mouth_voice: WireDiagVoice;
}
