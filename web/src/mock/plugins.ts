import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { unmetRequires } from '../shell/switches';
import type { ActionInput, UserPlugin } from '../shell/pluginTable';

/** agentd's reading of each built-in: `on` are the switches. `feature=service` in the page address: each plug-in's first service is not set up. */
function builtinState(on: Readonly<Record<string, boolean>>, demo: string | null, liveKey: boolean) {
  const live = { ready: liveKey, error: liveKey ? null : 'missing_api_key' };
  const kernel = { ready: true, error: null };
  const useLive = on.computer_use && on.screen_live && !(on.light_ai || on.harness_bridge);
  return Object.fromEntries(PLUGINS.map((p) => {
    const [switched, unmet] = [on[p.id] === true, unmetRequires(p.id, on)];
    const account = p.id === 'screen_live' ? (switched ? live : null)
      : p.id === 'computer_use' ? (useLive ? { ...live, source: 'screen_live' } : { ...kernel, source: 'kernel' })
        : ['model', 'model_high', 'own_account'].includes(p.cost) ? kernel : null;
    const services = Object.fromEntries((p.required_services as readonly string[]).map((id, i) => [id,
      !switched ? { state: 'off', reason: null } : i > 0 ? { state: 'unused', reason: null } : demo === 'service' ? { state: 'unavailable', reason: 'no_service' } : { state: 'ready', reason: null }]));
    const state = !switched ? 'off' : unmet.length ? 'missing_prerequisite' : account?.ready === false ? 'missing_account'
      : Object.values(services).some((s) => s.state === 'unavailable') ? 'missing_service' : 'usable';
    return [p.id, { on: switched, runs: switched && unmet.length === 0, unmet, state, account, services }];
  }));
}

/** 截图翻译 as agentd lists it once installed: a setting and an action on each input agentd takes. */
export const USER_PLUGIN: UserPlugin = {
  id: 'alice.screenshot-translate', kind: 'user', icon: null, section: 'custom', default: true,
  requires: ['light_ai|harness_bridge', 'screen_reading'], permissions: ['screenRecording'], outbound: ['kernel', 'shot', 'wintext'], cost: 'model',
  on: true, name: { 'zh-Hans': '截图翻译', en: 'Screenshot translate', ja: 'スクショ翻訳' },
  description: { 'zh-Hans': '把你按下时那一屏里的字翻成你选的语言，角色在通讯浮窗里念给你。', en: 'Translates the text on screen into the language you pick.', ja: '押したときの画面の文字を選んだ言語に訳します。' },
  author: 'alice', version: '1.0.0', prompt: null,
  settings: [{ key: 'target', kind: 'select', title: { 'zh-Hans': '翻成', en: 'Into', ja: '訳す言語' }, description: null,
    options: [{ value: 'zh-Hans', label: '简体中文' }, { value: 'en', label: 'English' }, { value: 'ja', label: '日本語' }], default: 'zh-Hans', value: 'zh-Hans' }],
  actions: [
    { id: 'translate', title: { 'zh-Hans': '翻译截图', en: 'Translate screenshot', ja: 'スクショを翻訳' }, inputs: ['screenshot'] },
    { id: 'japanese', title: { 'zh-Hans': '日语翻译', en: 'Into Japanese', ja: '日本語に翻訳' }, inputs: ['selection'] },
    { id: 'phrase', title: { 'zh-Hans': '翻一句话', en: 'Translate a line', ja: '一文を翻訳' }, inputs: ['typed'] },
  ],
  state: 'usable', reason: null, unmet: [],
};

export const PLUGIN_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZD0iTTQgNGgxNmExIDEgMCAwIDEgMSAxdjExYTEgMSAwIDAgMS0xIDFoLTlsLTUgNHYtNEg0YTEgMSAwIDAgMS0xLTFWNWExIDEgMCAwIDEgMS0xem0zIDR2MmgxMFY4em0wIDR2Mmg3di0yeiIgZmlsbD0iIzAwMCIgZmlsbC1ydWxlPSJldmVub2RkIi8+PC9zdmc+';

/** What 导入插件… stages in the demo: 礼貌改写 with its own icon, one action on the selection. */
export const STAGED_PLUGIN: UserPlugin = {
  ...USER_PLUGIN, id: 'bob.polite-rewrite', icon: PLUGIN_ICON, name: { 'zh-Hans': '礼貌改写', en: 'Polite rewrite', ja: '丁寧に書き換え' },
  description: { 'zh-Hans': '把选中的一段话改得更客气。', en: 'Makes the selected text more polite.', ja: '選んだ文をもっと丁寧にします。' },
  permissions: [], outbound: ['kernel', 'wintext'], author: 'bob', version: '0.2.0', settings: [],
  actions: [{ id: 'polish', title: { 'zh-Hans': '改得客气些', en: 'Make it polite', ja: '丁寧にする' }, inputs: ['selection'] }],
};

export function userPluginStore(initial: readonly UserPlugin[]) {
  let users = [...initial];
  const staged = new Map<string, UserPlugin>();
  return {
    list: () => users,
    make: ({ plugin_id: old, name, prompt, reads }: { plugin_id?: string; name: string; prompt: string; reads: 'none' | ActionInput }): UserPlugin => {
      const id = old ?? `mine.${`${users.length}`.padStart(8, '0')}`;
      const inputs = reads === 'none' ? [] : [reads];
      const made: UserPlugin = {
        ...USER_PLUGIN, id, name, prompt, description: null, author: null, version: null, settings: [],
        requires: ['light_ai|harness_bridge', ...(inputs.length ? ['screen_reading'] : [])], permissions: reads === 'screenshot' ? ['screenRecording'] : [],
        outbound: ['kernel', ...(reads === 'screenshot' ? ['shot'] : reads === 'selection' ? ['wintext'] : [])], actions: [{ id: 'ask', title: name, inputs }],
      };
      users = [...users.filter((u) => u.id !== id), made];
      return made;
    },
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

export const pluginsBody = (on: Readonly<Record<string, boolean>>, demo: string | null, liveKey: boolean, users: readonly UserPlugin[]) =>
  ({ builtin: builtinState(on, demo, liveKey), user: users });
