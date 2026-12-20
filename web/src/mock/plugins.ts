import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { unmetRequires } from '../shell/switches';
import type { UserPlugin } from '../shell/pluginTable';

const CALLS = { calls: 1, input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 20, output_tokens: 10, cost_usd: 0,
  unpriced: 1, incomplete: 0, failed: 0, cancelled: 0, local: 0, usage_missing: 0, pricing_unverified: 0, estimated_usd: 0.00051 };

/** agentd's reading of each built-in: `on` are the running plug-ins. With a ready kernel and every needed service up, but
 *  `feature=account` in the page address: the kernel has no model connection; `feature=service`: each plug-in's first service is not set up. */
function builtinState(on: Readonly<Record<string, boolean>>, demo: string | null, liveKey: boolean) {
  const live = { ready: liveKey, error: liveKey ? null : 'missing_api_key' };
  const kernel = demo === 'account' ? { ready: false, error: 'pi_connection_missing' } : { ready: true, error: null };
  const useLive = on.computer_use && on.screen_live && (!kernel.ready || !(on.light_ai || on.harness_bridge));
  return Object.fromEntries(PLUGINS.map((p) => {
    const running = on[p.id] === true;
    const unmet = unmetRequires(p.id, on);
    const account = p.id === 'screen_live' ? (running ? live : null)
      : p.id === 'computer_use' ? (useLive ? { ...live, source: 'screen_live' } : { ...kernel, source: 'kernel' })
        : ['model', 'model_high', 'own_account'].includes(p.cost) ? kernel : null;
    const services = Object.fromEntries((p.required_services as readonly string[]).map((id, i) => [id,
      !running ? { state: 'off', reason: null } : i > 0 ? { state: 'unused', reason: null } : demo === 'service' ? { state: 'unavailable', reason: 'no_service' } : { state: 'ready', reason: null }]));
    const state = !running ? 'off' : unmet.length ? 'missing_prerequisite' : account?.ready === false ? 'missing_account'
      : Object.values(services).some((s) => s.state === 'unavailable') ? 'missing_service' : 'usable';
    return [p.id, { running, state, requires_unmet: unmet, account, services }];
  }));
}

/** 截图翻译 as agentd lists it once installed: a setting and an action on each input agentd takes. */
export const USER_PLUGIN: UserPlugin = {
  id: 'alice.screenshot-translate', kind: 'user', icon: null, section: 'custom', default: true,
  requires: ['light_ai|harness_bridge', 'screen_reading'], permissions: ['screenRecording'], outbound: ['kernel', 'shot', 'wintext'], cost: 'model',
  on: true, name: { 'zh-Hans': '截图翻译', en: 'Screenshot translate', ja: 'スクショ翻訳' },
  description: { 'zh-Hans': '把你按下时那一屏里的字翻成你选的语言，角色在通讯浮窗里念给你。', en: 'Translates the text on screen into the language you pick.', ja: '押したときの画面の文字を選んだ言語に訳します。' },
  author: 'alice', version: '1.0.0', source: 'file',
  settings: [{ key: 'target', kind: 'select', title: { 'zh-Hans': '翻成', en: 'Into', ja: '訳す言語' }, description: null,
    options: [{ value: 'zh-Hans', label: '简体中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }], default: 'zh-Hans', value: 'zh-Hans' }],
  actions: [
    { id: 'translate', title: { 'zh-Hans': '翻译截图', en: 'Translate screenshot', ja: 'スクショを翻訳' }, inputs: ['screenshot'] },
    { id: 'japanese', title: { 'zh-Hans': '日语翻译', en: 'Into Japanese', ja: '日本語に翻訳' }, inputs: ['selection'] },
    { id: 'phrase', title: { 'zh-Hans': '翻一句话', en: 'Translate a line', ja: '一文を翻訳' }, inputs: ['typed'] },
  ],
  state: 'usable', reason: null, requires_unmet: [],
};

/** A package's own icon as agentd hands it over: a speech bubble with two lines. */
export const PLUGIN_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZD0iTTQgNGgxNmExIDEgMCAwIDEgMSAxdjExYTEgMSAwIDAgMS0xIDFoLTlsLTUgNHYtNEg0YTEgMSAwIDAgMS0xLTFWNWExIDEgMCAwIDEgMS0xem0zIDR2MmgxMFY4em0wIDR2Mmg3di0yeiIgZmlsbD0iIzAwMCIgZmlsbC1ydWxlPSJldmVub2RkIi8+PC9zdmc+';

/** What 导入插件… stages in the demo: 礼貌改写 with its own icon, one action on the selection. */
export const STAGED_PLUGIN: UserPlugin = {
  ...USER_PLUGIN, id: 'bob.polite-rewrite', icon: PLUGIN_ICON, name: { 'zh-Hans': '礼貌改写', en: 'Polite rewrite', ja: '丁寧に書き換え' },
  description: { 'zh-Hans': '把选中的一段话改得更客气。', en: 'Makes the selected text more polite.', ja: '選んだ文をもっと丁寧にします。' },
  permissions: [], outbound: ['kernel', 'wintext'], author: 'bob', version: '0.2.0', settings: [],
  actions: [{ id: 'polish', title: { 'zh-Hans': '改得客气些', en: 'Make it polite', ja: '丁寧にする' }, inputs: ['selection'] }],
};

/** The user plug-ins' state of one fake agentd, which the install, switch, settings and removal routes change. */
export function userPluginStore(initial: readonly UserPlugin[] = [USER_PLUGIN]) {
  let users = [...initial];
  const staged = new Map<string, UserPlugin>();
  return {
    list: () => users,
    stage: (): { token: string; preview: UserPlugin & { replaces: null } } => {
      const token = `${staged.size}`.padStart(32, '0');
      staged.set(token, STAGED_PLUGIN);
      return { token, preview: { ...STAGED_PLUGIN, replaces: null } };
    },
    decide: (token: string, confirm: boolean): UserPlugin | 'cancelled' | null => {
      const p = staged.get(token);
      if (!p) return null;
      staged.delete(token);
      if (!confirm) return 'cancelled';
      users = [...users.filter((u) => u.id !== p.id), p];
      return p;
    },
    set: (id: string, change: { on?: boolean; settings?: Record<string, unknown> }): UserPlugin | null => {
      const p = users.find((u) => u.id === id);
      if (!p) return null;
      const on = change.on ?? p.on;
      const next = {
        ...p, on, state: on ? 'usable' as const : 'off' as const,
        settings: p.settings.map((s) => (change.settings && s.key in change.settings ? { ...s, value: change.settings[s.key] } as typeof s : s)),
      };
      users = users.map((u) => (u.id === id ? next : u));
      return next;
    },
    remove: (id: string): boolean => {
      const had = users.some((u) => u.id === id);
      users = users.filter((u) => u.id !== id);
      return had;
    },
  };
}

/** GET /plugins as agentd answers it: the built-ins in plugins.json order with agentd's reading of each, then the user's. */
export function pluginsBody(on: Readonly<Record<string, boolean>>, demo: string | null = null, liveKey = false, users: readonly UserPlugin[] = [USER_PLUGIN]) {
  const state = builtinState(on, demo, liveKey);
  const builtins = PLUGINS.map((p) => ({
    id: p.id, icon: p.icon, section: p.section, entries: p.entries, default: p.default, requires: p.requires, permissions: p.permissions,
    outbound: p.outbound, cost: p.cost, kind: 'builtin', on: on[p.id] === true, ...state[p.id],
  }));
  return {
    plugins: [...builtins, ...users],
    usage: { ...CALLS, by_call: { mouth: CALLS }, by_channel: { anthropic_api: CALLS }, over_daily_cap: false, daily_budget_usd: 1.5, daily_token_cap: 200000 },
    at: '2026-10-23T15:20:01.123+08:00',
  };
}
