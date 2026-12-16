import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';

const CALLS = { calls: 1, input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 20, output_tokens: 10, cost_usd: 0,
  unpriced: 1, incomplete: 0, failed: 0, cancelled: 0, local: 0, usage_missing: 0, pricing_unverified: 0, estimated_usd: 0.00051 };

/** GET /plugins/state as agentd answers it: `on` are the running plug-ins. With a ready kernel and every needed service up, but
 *  `feature=account` in the page address: the kernel has no model connection; `feature=service`: each plug-in's first service is not set up. */
export function pluginsStateBody(on: Readonly<Record<string, boolean>>, demo: string | null = null, liveKey = false) {
  const live = { ready: liveKey, error: liveKey ? null : 'missing_api_key' };
  const kernel = demo === 'account' ? { ready: false, error: 'pi_connection_missing' } : { ready: true, error: null };
  const useLive = on.computer_use && on.screen_live && (!kernel.ready || !(on.light_ai || on.harness_bridge));
  const plugins = Object.fromEntries(PLUGINS.map((p) => {
    const running = on[p.id] === true;
    const unmet = (p.requires as readonly string[]).filter((item) => !item.split('|').some((id) => on[id] === true));
    const account = p.id === 'screen_live' ? (running ? live : null)
      : p.id === 'computer_use' ? (useLive ? { ...live, source: 'screen_live' } : { ...kernel, source: 'kernel' })
        : ['model', 'model_high', 'own_account'].includes(p.cost) ? kernel : null;
    const services = Object.fromEntries((p.required_services as readonly string[]).map((id, i) => [id,
      !running ? { state: 'off', reason: null } : i > 0 ? { state: 'unused', reason: null } : demo === 'service' ? { state: 'unavailable', reason: 'no_service' } : { state: 'ready', reason: null }]));
    const state = !running ? 'off' : unmet.length ? 'missing_prerequisite' : account?.ready === false ? 'missing_account'
      : Object.values(services).some((s) => s.state === 'unavailable') ? 'missing_service' : 'usable';
    return [p.id, { running, state, requires_unmet: unmet, account, services }];
  }));
  return { plugins, usage: { ...CALLS, by_call: { mouth: CALLS }, by_channel: { anthropic_api: CALLS }, over_daily_cap: false, daily_budget_usd: 1.5, daily_token_cap: 200000 },
    at: '2026-10-23T15:20:01.123+08:00' };
}
