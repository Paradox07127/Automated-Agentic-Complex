// Diag demo data beyond agentd's current endpoints: the `sparse` day.
import type { WireUsage } from '../domain';

export const use = (calls: number, input: number, cache: number, out: number, cost = 0, unpriced = 0): WireUsage => ({
  calls,
  input_tokens: input,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: cache,
  output_tokens: out,
  cost_usd: cost,
  unpriced,
  incomplete: 0,
  failed: 0,
  cancelled: 0,
  local: 0,
  usage_missing: 0,
  pricing_unverified: 0,
  estimated_usd: 0,
});

export const BY_CHANNEL: Record<string, WireUsage> = {
  anthropic_api: use(160, 92_000, 400_000, 48_000, 0.4),
  chatgpt_subscription: use(12, 60_000, 90_000, 10_000, 0, 12),
  deepseek_api: use(42, 30_000, 8000, 4000, 0.02),
};

/** `demo=sparse`: nine turns today, three in the last hour. */
export const SPARSE_TURNS: Array<[number, number, string, TurnRes, number]> = [
  [9, 12, 'text', 'completed', 2600],
  [10, 2, 'text', 'completed', 3100],
  [10, 48, 'proactive', 'completed', 1900],
  [11, 5, 'voice', 'completed', 2300],
  [11, 6, 'text', 'completed', 1700],
  [12, 30, 'proactive', 'completed', 900],
  [13, 44, 'text', 'completed', 2800],
  [14, 6, 'proactive', 'blocked', 420],
  [14, 21, 'text', 'failed', 3900],
];
type TurnRes = 'completed' | 'failed' | 'blocked';

export const SPARSE_BY_CALL: Record<string, WireUsage> = { desktop_task: use(6, 18_000, 50_000, 5000, 0.04), observation_summary: use(5, 4000, 12_000, 1000, 0.01), proactive_decide: use(3, 3000, 3000, 600, 0.01) };
export const SPARSE_BY_CHANNEL: Record<string, WireUsage> = { anthropic_api: use(11, 21_000, 64_000, 6000, 0.05), deepseek_api: use(3, 4000, 1000, 600, 0.01) };
