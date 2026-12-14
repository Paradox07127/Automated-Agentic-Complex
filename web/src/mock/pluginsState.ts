import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';

const CALLS = { calls: 1, input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 20, output_tokens: 10, cost_usd: 0,
  unpriced: 1, incomplete: 0, failed: 0, cancelled: 0, local: 0, usage_missing: 0, pricing_unverified: 0, estimated_usd: 0.00051 };

/** GET /plugins/state as agentd answers it with a ready kernel and every needed service up: `on` are the running plug-ins. */
export function pluginsStateBody(on: Readonly<Record<string, boolean>>) {
  const plugins = Object.fromEntries(PLUGINS.map((p) => {
    const running = on[p.id] === true;
    const unmet = (p.requires as readonly string[]).filter((item) => !item.split('|').some((id) => on[id] === true));
    const account = ['model', 'model_high', 'own_account'].includes(p.cost) ? { ready: true, error: null } : null;
    const services = Object.fromEntries((p.required_services as readonly string[]).map((id, i) => [id, { state: !running ? 'off' : i === 0 ? 'ready' : 'unused', reason: null }]));
    return [p.id, { running, state: !running ? 'off' : unmet.length ? 'missing_prerequisite' : 'usable', requires_unmet: unmet, account, services }];
  }));
  return { plugins, usage: { ...CALLS, by_call: { mouth: CALLS }, by_channel: { anthropic_api: CALLS }, over_daily_cap: false, daily_budget_usd: 1.5, daily_token_cap: 200000 },
    at: '2026-10-23T15:20:01.123+08:00' };
}
