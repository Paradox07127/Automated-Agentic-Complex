import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { pluginsStateBody } from './pluginsState';

/** A user plug-in as agentd lists it once installed: 截图翻译 with one setting and one action. */
export const USER_PLUGIN = {
  id: 'alice.screenshot-translate', kind: 'user', icon: null, section: 'custom', default: true,
  requires: ['light_ai|harness_bridge', 'screen_reading'], permissions: ['screenRecording'], outbound: ['kernel', 'shot'], cost: 'model',
  on: true, name: { 'zh-Hans': '截图翻译', en: 'Screenshot translate' },
  description: { 'zh-Hans': '把你按下时那一屏里的字翻成你选的语言', en: 'Translates the text on screen into the language you pick' },
  author: 'alice', version: '1.0.0', source: 'file',
  settings: [{ key: 'target', kind: 'select', title: { 'zh-Hans': '翻成', en: 'Into' }, description: null,
    options: [{ value: 'zh-Hans', label: '简体中文' }, { value: 'en', label: 'English' }], default: 'zh-Hans', value: 'zh-Hans' }],
  actions: [{ id: 'translate', title: { 'zh-Hans': '翻译截图', en: 'Translate screenshot' }, inputs: ['screenshot'] }],
  state: 'usable', reason: null, requires_unmet: [] as string[],
};

/** GET /plugins as agentd answers it: the built-ins of pluginsStateBody with their plugins.json fields, then USER_PLUGIN. */
export function pluginsBody(on: Readonly<Record<string, boolean>>, demo: string | null = null, liveKey = false) {
  const state = pluginsStateBody(on, demo, liveKey);
  const builtins = PLUGINS.map((p) => ({
    id: p.id, icon: p.icon, section: p.section, default: p.default, requires: p.requires, permissions: p.permissions,
    outbound: p.outbound, cost: p.cost, kind: 'builtin', on: on[p.id] === true, ...state.plugins[p.id],
  }));
  return { plugins: [...builtins, USER_PLUGIN], usage: state.usage, at: state.at };
}

/** POST /plugins/install: USER_PLUGIN staged for the user to confirm, as a first install. */
export const installBody = () => ({ token: '0123456789abcdef0123456789abcdef', preview: { ...USER_PLUGIN, replaces: null } });
