import { useCallback, useContext, useMemo } from 'react';
import { SettingsCtx } from './ctx';
import { ROUTES, routeIds, type Vals } from './fields';
import { getBridge } from '../../bridge';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import { windowsOnly } from '../../bridge/platformText';
import i18next, { tKey } from '../../i18n';
import type { Resources } from '../../../../protocol/i18n/resources';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { itemKey } from '../../../../protocol/i18n/settings-keys.mts';
import { SHOWN_WHEN } from '../character/sections';
import { useDevMode } from '../../shell/devMode';
import type { NavTarget } from '../../shell/nav';
import { pluginKey, usePlugins, type PluginState } from '../../shell/plugins';
import type { KitGlyphName } from '../../ui/game';

// 角色与桌面, AI 引擎 and 隐私与数据 keep the ids 'behavior', 'kernel' and 'privacy' that other pages and agentd actions link to.
export const DEFAULT_GROUP: GroupId = 'general';

/** Where a row is: a group of 设置, or a plug-in's card on 功能. */
export type RowGroup = GroupId | 'features';

export const GROUP_ICON: Record<GroupId, KitGlyphName> = {
  general: 'ui_main_menu_option_btn',
  behavior: 'charinfo_icon',
  render: 'icon_settings_video',
  kernel: 'hubdata',
  privacy: 'icon_settings_account',
  keys: 'icon_settings_key',
  about: 'icon_settings_other',
};

export const groupLabel = (id: string): string => SETTING_GROUPS.find((g) => g.id === id)!.label;

/** Rows that exist only while the kernel is Pi; search leaves them out for other kernels. */
const PI_ONLY_ROWS: ReadonlySet<string> = new Set(['runsrc', 'piApproval', 'piTools', 'maxCost', 'svc', 'apiBase', 'chatModel', 'think', 'mtest', 'ctxWindow', 'maxOut', 'images', 'reasoning', 'svc_llm_presets']);

/** Rows of the other kernels' account and model; search leaves them out for Pi. */
const NOT_PI_ROWS: ReadonlySet<string> = new Set(['acct', 'kernelLogin', 'mainModel', 'mainEffort']);

/** Groups whose values come from agentd but for a block of config.json rows (`RowSource`); they turn read-only when the backend is down. */
export const NEEDS_AGENTD: RowGroup[] = ['kernel'];

/** Groups holding config.json rows; they turn read-only when the shell cannot read it, but for their blocks of agentd rows (`RowSource`). */
export const NATIVE_GROUPS: RowGroup[] = ['general', 'features', 'privacy', 'keys', 'about'];

export function isGroup(v: string | null | undefined): v is GroupId {
  return SETTING_GROUPS.some((g) => g.id === v);
}

export const DELETE_WHAT: Record<string, string> = {
  get wintext() { return i18next.t('settings:deleteWhat.wintext'); },
  get web() { return i18next.t('settings:deleteWhat.web'); },
  get typing() { return i18next.t('settings:deleteWhat.typing'); },
  get agent_sessions() { return i18next.t('settings:deleteWhat.agent_sessions'); },
  get shot() { return i18next.t('settings:deleteWhat.shot'); },
  get bgshot() { return i18next.t('settings:deleteWhat.shot'); },
};

type ElsewhereGroup = '@memory' | '@mmd';

/** One searchable setting. `features` and the groups starting with `@` are on another page. Restart marks come from the native schema. */
export interface RegEntry {
  id: string;
  group: RowGroup | ElsewhereGroup;
  section: string;
  label: string;
  keywords: string;
  deletesData: boolean;
}

type Section = keyof Resources['settings']['sections'];

/** A row settings.json does not have. Its title is `settings:rows.<id>`, or the shared label (plugins, common) it equals; its search words `settings:keywords.<id>`. */
type Raw = [id: string, group: RegEntry['group'], section: Section, label?: string];

/** In search order: such rows, and settings.json's by id; one of its rows not named here comes last. */
const RAW: (string | Raw)[] = [
  ['plugins.voice', 'features', 'chat', 'plugins:voice'],
  'mute', 'voice_volume', 'micDevice', 'soundOutput',
  ['tts', 'features', 'chat', 'settings:feature.rows.tts'],
  'uiLang',
  ['replyLang', 'general', 'language'],
  ['speakWhen', 'features', 'chat', 'settingsItems:items.proactive_speech'],
  ['quiet_hours', 'features', 'chat'],
  'n_done', 'n_appr', 'n_err', 'n_brief', 'n_remind', 'sysnotify',
  ['k_ask', 'kernel', 'act'],
  ['webAccess', 'kernel', 'act'],
  ['plugins.computer_use', 'features', 'act', 'plugins:computer_use'],
  ['plugins.screen_live', 'features', 'act', 'plugins:screen_live'],
  'liveAppearance', 'liveModel', 'liveScope',
  ['plugins.personal_agent', 'features', 'act', 'plugins:personal_agent'],
  ['scope', 'features', 'act'],
  ['plugins.external_access', 'features', 'act', 'plugins:external_access'],
  ['plugins.card_game', 'features', 'act', 'plugins:card_game'],
  ['plugins.motion_generation', 'features', 'create', 'plugins:motion_generation'],
  ['plugins.motion_capture', 'features', 'create', 'plugins:motion_capture'],
  ['plugins.dance', 'features', 'create', 'plugins:dance'],
  ['perms', 'privacy', 'permissions'],
  ['screenRecording', 'privacy', 'permissions'],
  ['accessibility', 'privacy', 'permissions'],
  ['microphone', 'privacy', 'permissions'],
  ['inputMonitoring', 'privacy', 'permissions'],
  ['automation', 'privacy', 'permissions'],
  ['browserAutomation', 'privacy', 'permissions'],
  ['notifications', 'privacy', 'permissions'],
  ['out', 'privacy', 'outbound'],
  ['plugins.screen_awareness', 'features', 'sense', 'plugins:screen_awareness'],
  'wintext', 'web', 'typing', 'actions', 'bgshot',
  ['plugins.screen_reading', 'features', 'sense', 'plugins:screen_reading'],
  'shot',
  ['plugins.coding_sessions', 'features', 'sense', 'plugins:coding_sessions'],
  ['hooks', 'features', 'sense'],
  ['plugins.daily_brief', 'features', 'sense', 'plugins:daily_brief'],
  ['brief_weekly', 'features', 'sense'],
  ['briefHour', 'features', 'sense'],
  'keys', 'mask',
  ['exclude', 'features', 'sense'],
  'appTheme', 'winBg', 'glassAlpha', 'reduceMotion', 'uiZoom', 'capHide', 'switchTitle',
  ['plugins.light_ai', 'features', 'chat', 'plugins:light_ai'],
  ['kcur', 'kernel', 'engine'],
  ['kernel', 'kernel', 'engine'],
  ['acpAgent', 'kernel', 'engine'],
  ['svc', 'kernel', 'account'],
  ['apiBase', 'kernel', 'account'],
  ['apikey', 'kernel', 'account'],
  ['acct', 'kernel', 'account'],
  ['kernelLogin', 'kernel', 'account'],
  ['provider', 'kernel', 'account'],
  ['chatModel', 'kernel', 'model'],
  ['think', 'kernel', 'model'],
  ['mtest', 'kernel', 'model'],
  ['ctxWindow', 'kernel', 'model'],
  ['maxOut', 'kernel', 'model'],
  ['images', 'kernel', 'model'],
  ['reasoning', 'kernel', 'model'],
  ['mainModel', 'kernel', 'model'],
  ['mainEffort', 'kernel', 'model'],
  ['routes', 'kernel', 'model'],
  ['piApproval', 'kernel', 'run'],
  ['maxCost', 'kernel', 'run'],
  ['runsrc', 'kernel', 'run'],
  ['piTools', 'kernel', 'run'],
  ['capUsd', 'kernel', 'usageLimit'],
  ['capTokens', 'kernel', 'usageLimit'],
  ['unpricedIn', 'kernel', 'usageLimit'],
  ['unpricedOut', 'kernel', 'usageLimit'],
  ['workspace', 'kernel', 'run'],
  ['exe', 'kernel', 'run'],
  'voiceProvider', 'gsvVariant', 'voiceModelSource', 'voiceInlineSounds',
  ['svc_tts', 'features', 'chat', 'settingsItems:items.voice_provider'],
  ['svc_motion', 'features', 'create'],
  ['motionBackend', 'features', 'create'],
  ['motionAmbient', 'features', 'create'],
  ['motionSteps', 'features', 'create'],
  ['motionTextWeight', 'features', 'create'],
  ['motionPathWeight', 'features', 'create'],
  ['motionToken', 'features', 'create'],
  ['svc_mocap', 'features', 'create'],
  ['mocapToken', 'features', 'create'],
  ['svc_llm', 'kernel', 'account'],
  ['svc_llm_presets', 'kernel', 'account', 'settingsGroups:engineSteps.localPreset.title'],
  'hk_ptt', 'hk_talk', 'hk_quick', 'hk_look', 'hk_hide', 'hk_pass', 'hk_wheel', 'hk_sel',
  ['hk_cmdk', 'keys', 'inWindow', 'common:nav.quickSearch'],
  ['archive', 'privacy', 'retention'],
  ['datadir', 'privacy', 'retention'],
  ['delrecent', 'features', 'sense'],
  ['delact', 'features', 'sense'],
  ['reset', 'about', 'troubleshooting'],
  ['delall', 'privacy', 'delete'],
  ['ver', 'about', 'about'],
  'update', 'updateChannel', 'login',
  ['desktopShortcut', 'general', 'startup'],
  ['copydiag', 'about', 'troubleshooting'],
  ['logdir', 'about', 'troubleshooting'],
  ['onb', 'about', 'troubleshooting'],
  ['fonts', 'about', 'troubleshooting'],
  ['dev', 'about', 'troubleshooting'],
  ['agentd', 'about', 'troubleshooting'],
  ['devparams', 'about', 'troubleshooting'],
  ['look-scale', 'render', 'quality', 'settingsGroups:character.size'],
  ['render-load', 'render', 'quality', 'character:renderLoad.title'],
  'beh.stay', 'beh.framing', 'avatar_click', 'rnd.fps', 'beh.sit', 'beh.push', 'beh.lean', 'beh.inertia', 'beh.watch', 'beh.mouse', 'beh.touch',
  'beh.pinch', 'beh.greet', 'beh.mood', 'beh.face', 'beh.rail', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint', 'rnd.yaw', 'rnd.pitch',
  'rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outline', 'rnd.ground', 'rnd.weather', 'rnd.batt', 'rnd.scale', 'rnd.detail',
  'rnd.texLimit', 'rnd.selfShadow', 'rnd.lights', 'rnd.bloom', 'rnd.particles', 'rnd.aa', 'rnd.shadow', 'rnd.texture', 'rnd.quality', 'rnd.sharpen',
  'beh.physics', 'beh.importedPhysics', 'beh.clothLightness', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround', 'rnd.zoom', 'rnd.sway',
  'rnd.closeup', 'rnd.track', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise',
  'rnd.bustCover', 'rnd.bustEdge',
  ['about-you', '@memory', 'memoryProfile'],
];

const TABLE: ReadonlyMap<string, Raw> = new Map(SETTINGS.flatMap((s): [string, Raw][] => {
  if (!s.page) return [];
  const [group, section] = s.page.split('/') as [RegEntry['group'], Section];
  return [[s.id, [s.id, group, section, s.title ?? itemKey(s.key)]]];
}));

const DELETES = new Set([...SETTINGS.filter((s) => s.revoke).map((s) => s.id), 'delrecent', 'delact', 'delall']);

/** The other kernels' rows, which protocol/plugins/plugins.json names by their group alone. */
const KERNEL_BRIDGE_ROWS: Readonly<Record<string, PluginId>> = Object.fromEntries(
  ['acpAgent', 'acct', 'kernelLogin', 'provider', 'mainModel', 'mainEffort', 'routes', ...ROUTES.flatMap((p) => Object.values(routeIds(p)))].map((id) => [id, 'harness_bridge' as const]),
);

/** Rows a plug-in owns: the `<group>.<row>` entries of its `web.settings` in protocol/plugins/plugins.json (a dotless entry names a group), and the kernel rows above. */
const ROW_PLUGIN: Readonly<Record<string, PluginId>> = {
  ...KERNEL_BRIDGE_ROWS,
  ...Object.fromEntries(PLUGINS.flatMap((p) => (p.web.settings as readonly string[]).flatMap((s) => (s.includes('.') ? [[s.slice(s.indexOf('.') + 1), p.id]] : [])))),
};

/** Troubleshooting tools and how the AI engine is wired up. A row whose effect the user sees, hears or pays for is not one of them. */
export const DEV_ROWS: ReadonlySet<string> = new Set(['routes', 'piTools', 'agentd', 'devparams', 'runsrc', 'exe', 'provider', 'apiBase', 'unpricedIn', 'unpricedOut', 'logdir']);

export const REGISTRY: RegEntry[] = [...new Set([...RAW, ...TABLE.keys()])].map((r) => (typeof r === 'string' ? TABLE.get(r)! : r)).map(([id, group, section, label = `settings:rows.${id}`]) => ({
  id,
  group,
  get section() {
    return i18next.t(`settings:sections.${section}`);
  },
  get label() {
    return tKey(label);
  },
  get keywords() {
    return tKey(`settings:keywords.${id}`);
  },
  deletesData: DELETES.has(id),
}));

const BY_ID: ReadonlyMap<string, RegEntry> = new Map(REGISTRY.map((r) => [r.id, r]));

/** Rows that name macOS or its parts: their label and keywords on the Windows shell. */
const WINDOWS_TEXT: Readonly<Record<string, Partial<Pick<RegEntry, 'label' | 'keywords'>>>> = {
  'rnd.bustCover': {
    get label() {
      return i18next.t('settingsItems:itemsWindows.bust_cover_taskbar');
    },
    get keywords() {
      return i18next.t('settings:keywordsWindows.rnd.bustCover');
    },
  },
  ver: {
    get keywords() {
      return i18next.t('settings:keywordsWindows.ver');
    },
  },
};

function onShell(r: RegEntry): RegEntry {
  const text = windowsOnly(WINDOWS_TEXT[r.id]);
  return text ? { ...r, ...text } : r;
}

/** Values another row's control sets: a name in notices and in the restart and reset lists, no search result of their own. */
const OTHER_LABEL: Readonly<Record<string, string>> = {
  get piProvider() {
    return i18next.t('settings:rows.svc');
  },
  get 'plugins.harness_bridge'() {
    return i18next.t('plugins:harness_bridge');
  },
  get proactive() {
    return i18next.t('settingsItems:items.interaction_preset');
  },
  get speakUp() {
    return i18next.t('settingsItems:items.proactive_speech');
  },
  get grain() {
    return i18next.t('settingsItems:items.screen_context_level');
  },
  get agent_sessions() {
    return i18next.t('plugins:coding_sessions');
  },
  // The voice card's services other than svc_tts, as servicesDraft's serviceName names them.
  get svc_tts_api() {
    return i18next.t('settingsItems:options.voice_provider.gsv_api');
  },
  get svc_tts_openai() {
    return i18next.t('settingsItems:options.voice_provider.openai_speech');
  },
  get svc_tts_breeze() {
    return i18next.t('settingsItems:options.voice_provider.breeze_api');
  },
};

export function labelOf(id: string): string {
  const r = BY_ID.get(id);
  // A route cell reads as its table.
  return r ? onShell(r).label : (OTHER_LABEL[id] ?? (id.startsWith('route_') ? labelOf('routes') : id));
}

/** Setting keys with no row of their own, by the row whose control writes them: a link, a highlight or a group lookup lands there. */
const WRITTEN_BY: Readonly<Record<string, string>> = {
  agent_sessions: 'plugins.coding_sessions',
  brief_daily: 'plugins.daily_brief',
  grain: 'wintext',
  proactive: 'speakWhen',
  speakUp: 'speakWhen',
  'plugins.harness_bridge': 'plugins.light_ai',
  'beh.pat': 'beh.touch',
  'rnd.lightPitch': 'rnd.lightYaw',
};

export const rowOf = (id: string): string => WRITTEN_BY[id] ?? id;

/** The rows each plug-in's card on 功能 holds under 细项 (its switch is the card itself). */
const CARD_ROWS: Readonly<Partial<Record<PluginId, readonly string[]>>> = {
  light_ai: ['speakWhen', 'quiet_hours'],
  voice: ['mute', 'voice_volume', 'soundOutput', 'micDevice', 'tts', 'svc_tts', 'voiceProvider', 'gsvVariant', 'voiceModelSource', 'voiceInlineSounds', 'svc_tts_api', 'svc_tts_openai', 'svc_tts_breeze'],
  screen_awareness: ['wintext', 'web', 'typing', 'actions', 'bgshot'],
  screen_reading: ['shot'],
  computer_use: ['shot'],
  coding_sessions: ['hooks'],
  daily_brief: ['brief_weekly', 'briefHour'],
  personal_agent: ['scope'],
  screen_live: ['liveAppearance', 'liveModel', 'liveScope'],
  motion_generation: ['svc_motion', 'motionBackend', 'motionAmbient', 'motionSteps', 'motionTextWeight', 'motionPathWeight', 'motionToken'],
  motion_capture: ['svc_mocap', 'mocapToken'],
};

/** A plug-in's own rows without its switch: those under its card, then the rest plugins.json gives it. */
export function featureRows(p: PluginId): string[] {
  const elsewhere = Object.entries(ROW_PLUGIN).filter(([id, owner]) => owner === p && groupOf(id) != null).map(([id]) => id);
  return [...new Set([...(CARD_ROWS[p] ?? []), ...elsewhere])];
}

/** The plug-in whose card holds a row or is that switch, null for a row of 设置; of a row on two cards (ROW_ALSO), the second while it alone is `on`. */
export function cardOf(id: string, on?: (id: PluginId) => boolean): PluginId | null {
  const row = rowOf(id);
  const owner = CARD_OWNER.get(row) ?? null;
  const also = ROW_ALSO[row];
  return on && owner && also && !on(owner) && on(also) ? also : owner;
}

export function groupOf(id: string): RowGroup | null {
  const g = BY_ID.get(rowOf(id))?.group;
  return g && (g === 'features' || isGroup(g)) ? g : null;
}

/** cardOf's answers: each plug-in's switch, then the rows on 功能, each under the plug-in plugins.json gives it to, else the first that lists it. */
const CARD_OWNER: ReadonlyMap<string, PluginId> = (() => {
  const m = new Map<string, PluginId>(PLUGINS.map((p) => [pluginKey(p.id), p.id]));
  for (const p of PLUGINS) for (const row of featureRows(p.id)) if (!m.has(row) && groupOf(row) === 'features') m.set(row, ROW_PLUGIN[row] ?? p.id);
  return m;
})();

/** Rows their group draws only under a condition the other gates do not cover; search lists them only while it holds. */
const DRAWN_WHEN: Readonly<Record<string, (value: (id: string) => unknown) => boolean>> = {
  desktopShortcut: () => getBridge().capabilities.desktopShortcut,
  'look-scale': () => getBridge().capabilities.avatar,
  'render-load': () => getBridge().capabilities.avatar,
  acpAgent: (value) => value('kernel') === 'acp',
  apiBase: (value) => !['chatgpt', 'deepseek', 'xai', 'pi_catalog', 'compatible'].includes(String(value('svc') ?? 'chatgpt')),
};

/** The rows a search finds: those their group draws now. `dev`: whether a developer row shows; `perms`: the permission rows are read. */
export function searchSettings(q: string, vals: Vals, plugins: PluginState, dev: (id: string) => boolean, perms: boolean): RegEntry[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const pi = vals.kernel === 'pi';
  return REGISTRY.map(onShell).filter((r) => `${r.label} ${r.section} ${r.keywords}`.toLowerCase().includes(needle)
    && SHOWN_WHEN[r.id]?.(vals) !== false && DRAWN_WHEN[r.id]?.((id) => vals[id]) !== false && !(pi ? NOT_PI_ROWS : PI_ONLY_ROWS).has(r.id) && rowShown(r.id, plugins, dev(r.id), pi)
    && (perms || r.id === 'perms' || r.section !== i18next.t('settings:sections.permissions')));
}

/** The page a found row is on. */
export const entryTarget = ({ id, group }: RegEntry): NavTarget =>
  group === '@memory' ? { page: 'memory', view: 'about' }
    : group === '@mmd' ? { page: 'character', pane: 'mmd' }
      : group === 'features' ? { page: 'features', item: id } : { page: 'settings', group, item: id };

type HelperBit = 'helperPushToTalk' | 'helperSoundOutputs' | 'helperWindowText' | 'helperTypedText' | 'helperActionTimeline' | 'helperSelectedText';

/** Rows whose feature needs platform helper ops: the capability bit that says the running helper has them. */
const ROW_HELPER: Readonly<Record<string, HelperBit>> = {
  hk_ptt: 'helperPushToTalk', hk_talk: 'helperPushToTalk', micDevice: 'helperPushToTalk', soundOutput: 'helperSoundOutputs', wintext: 'helperWindowText',
  typing: 'helperTypedText', actions: 'helperActionTimeline', hk_sel: 'helperSelectedText',
};

/** Rows Pi has too: under Pi, which runs on light_ai alone, light_ai owns them in place of harness_bridge. */
const KERNEL_ROWS: ReadonlySet<string> = new Set(['provider', 'mainModel', 'routes', ...ROUTES.flatMap((p) => Object.values(routeIds(p)))]);

const rowPlugin = (id: string, pi: boolean): PluginId | undefined => (pi && KERNEL_ROWS.has(id) ? 'light_ai' : ROW_PLUGIN[id]);

/** Rows another plug-in reads too: its card holds them as well, and either plug-in on is enough. */
const ROW_ALSO: Readonly<Partial<Record<string, PluginId>>> = { shot: 'computer_use' };

/** Rows that work while their plug-in is off: agentd clears Screen Awareness's records without starting it. */
export const OFF_ROWS: ReadonlySet<string> = new Set(['delrecent', 'delact']);

/** Whether a row shows: its plug-in is on (or it is one of OFF_ROWS), and a developer row only in 开发者模式. Ids outside the registry count too. */
export function rowShown(id: string, plugins: PluginState, devMode: boolean, pi = false): boolean {
  const p = rowPlugin(id, pi);
  const also = ROW_ALSO[id];
  return (!p || OFF_ROWS.has(id) || plugins[p] || (!!also && plugins[also])) && (devMode || !DEV_ROWS.has(id));
}

/** The running switches, and those saved on that wait for the restart. */
export const pluginsSavedOn = (running: PluginState, vals: Readonly<Record<string, unknown>>): PluginState =>
  Object.fromEntries(PLUGINS.map((p) => [p.id, running[p.id] || vals[pluginKey(p.id)] === true])) as PluginState;

/** The plug-ins on: inside the settings page a switch saved on counts too; outside it, the running switches alone. */
export function usePluginsOn(): { plugins: PluginState; pi: boolean } {
  const running = usePlugins();
  const model = useContext(SettingsCtx)?.model;
  const vals = model?.vals;
  const pi = model?.value('kernel') === 'pi';
  const plugins = useMemo(() => (vals ? pluginsSavedOn(running, vals) : running), [running, vals]);
  return { plugins, pi };
}

/** Whether developer rows show: in 开发者模式, and the one a link or fix button led to (`?item=`) outside it too. */
function useDevRow(): (id: string) => boolean {
  const devMode = useDevMode();
  const item = useContext(SettingsCtx)?.item;
  return useCallback((id: string) => devMode || id === item, [devMode, item]);
}

export function useRowShown(): (id: string) => boolean {
  const dev = useDevRow();
  const { plugins, pi } = usePluginsOn();
  return useCallback((id: string) => rowShown(id, plugins, dev(id), pi), [plugins, dev, pi]);
}

/** The plug-in that is off and owns the row, or null; null too for a developer row that does not show. */
export function useRowOff(): (id: string) => PluginId | null {
  const dev = useDevRow();
  const { plugins, pi } = usePluginsOn();
  return useCallback((id: string) => {
    const p = rowPlugin(id, pi);
    return p && !rowShown(id, plugins, true, pi) && (dev(id) || !DEV_ROWS.has(id)) ? p : null;
  }, [plugins, dev, pi]);
}

/** 「<plug-in>」已关闭, and the group its switch is in. harness_bridge has no switch of its own: 「AI 对话」 above its rows turns it on. */
export function pluginOffText(p: PluginId): string {
  if (p === 'harness_bridge') return i18next.t('settings:controls.turnOnAbove', { plugin: labelOf(pluginKey('light_ai')) });
  const sw = pluginKey(p);
  return i18next.t('settings:controls.pluginOff', { plugin: labelOf(sw), group: i18next.t('common:nav.features') });
}

/** Whether the row's feature needs helper ops the running helper has not got. */
export function helperLacks(id: string): boolean {
  const bit = ROW_HELPER[id];
  return bit != null && !getBridge().capabilities[bit];
}
