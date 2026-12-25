// agentd shapes the settings page reads that the shared wire layer does not carry.
import type { AgentScopesResponse, ChatgptAuthResponse, ModelSettingsResponse, ModelTestResponse } from '../../bridge/agentd-routes.generated';
import type { WireDiagBudget, WireDiagConnections, WireDiagGate, WireDiagHooks, WireDiagVoice } from '../../domain/wire';

/** GET and POST /model/settings (model_backends.py public()): pi's credentials; `provider` and its `model` are pi's default connection. A key itself never comes back. */
export type WireModelSettings = Omit<ModelSettingsResponse, 'backends'> & { backends: Record<ModelProvider, WireBackendConfig> };
export type ModelProvider = ModelSettingsResponse['provider'];
type Backends = ModelSettingsResponse['backends'];
/** Any provider's saved connection: `base_url` is absent for `compatible`, whose address is the shell's `services.llm`; the image, window and reasoning fields are only `compatible`'s, `pi_provider` and `user_key` only `pi_catalog`'s. */
export type WireBackendConfig = Pick<Backends['pi_catalog'], 'model' | 'reasoning_effort' | 'has_key'> & Partial<Backends['pi_catalog'] & Backends['compatible']>;
/** The Pi SDK's thinking levels. */
export type ThinkingLevel = Exclude<WireBackendConfig['reasoning_effort'], ''>;
export type WireChatgpt = ChatgptAuthResponse;

/** POST /model/test: `provider`, `tokens` and `cost_usd` are null off Pi, and `cost_usd` also on an unpriced connection. */
export type WireModelTest = Omit<ModelTestResponse, 'tokens'> & {
  tokens: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } | null;
};

/** One `/model/catalog` model; the capabilities are null for a model that Pi's catalog lacks, `priced` for each one of ChatGPT's. */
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

/** POST /model/catalog: Pi's offline catalog for its services (`providers`: the ones a key reaches), with `refresh` the service's models which that catalog lacks too, else the service's own list and no providers. */
export interface WireCatalog {
  /** `user_key`: runs with the key in the user's own Pi config. */
  providers: Array<{ id: string; name: string; user_key?: boolean }>;
  /** Set when that config could not be read. */
  user_models_error?: string;
  models: WireCatalogModel[];
}

/** GET /agent/scopes rows (workspace.py create_scope / get_scope); times are epoch seconds. */
export type WireScope = Omit<AgentScopesResponse['scopes'][number], 'kind' | 'files'> & Partial<Pick<AgentScopesResponse['scopes'][number], 'files'>>;

/** In force: not revoked, and not past its expiry when it has one. */
export const scopeLive = (s: WireScope, nowMs: number) => !s.revoked && (s.expires_at === null || s.expires_at * 1000 > nowMs);

/** The `/diag/state` blocks this page reads; the diag stream's `state` event carries the same object, its `blocks` events the changed ones. */
export interface WireDiagSlice {
  gate: WireDiagGate;
  budget: WireDiagBudget;
  hooks: WireDiagHooks;
  connections: WireDiagConnections;
  mouth_voice: WireDiagVoice;
}
