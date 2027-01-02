import { useCallback, useContext, useMemo } from 'react';
import { SettingsCtx } from './ctx';
import type { Vals } from './fields';
import type { PermRow } from './perms';
import type { RuntimeService } from '../../bridge/runtimeSnapshot';
import type { DailiesResponse } from '../../bridge/agentd-routes.generated';
import { voiceInterface, VOICES } from '../../../../protocol/ui-bridge/services.mts';
import { getBridge } from '../../bridge';
import { hasCardMemory } from '../../bridge/platformText';
import type { WireRuntimePublic } from '../../domain/wire';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import i18next, { tKey } from '../../i18n';
import type { Resources } from '../../../../protocol/i18n/resources';
import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { itemKey } from '../../../../protocol/i18n/settings-keys.mts';
import { PADS, SHOWN_WHEN } from './sections';
import { useDevMode } from '../../shell/devMode';
import { hasUiSounds } from '../../shell/uiSound';
import type { NavTarget } from '../../shell/nav';
import { pluginKey, usePlugins, type PluginState } from '../../shell/plugins';
import type { IconName } from '../../ui';

// 角色, AI 引擎 and 隐私与数据 keep the ids 'behavior', 'kernel' and 'privacy' that other pages and agentd actions link to.
export const DEFAULT_GROUP: GroupId = 'general';

/** Where a row is: a group of 设置, or a plug-in's card on 功能. */
export type RowGroup = GroupId | 'features';

export const GROUP_ICON: Record<GroupId, IconName> = {
  general: 'settings',
  behavior: 'character',
  desktop: 'monitor',
  render: 'image',
  kernel: 'kernel',
  privacy: 'shield',
  keys: 'keys',
  about: 'info',
};

export const groupLabel = (id: string): string => SETTING_GROUPS.find((g) => g.id === id)!.label;

/** Rows that exist only while the kernel is Pi; search leaves them out for other kernels. */
const PI_ONLY_ROWS: ReadonlySet<string> = new Set(['runsrc', 'piTools', 'maxCost', 'svc', 'apiBase', 'chatModel', 'think', 'ctxWindow', 'images', 'reasoning', 'svc_llm']);

/** Rows of the other kernels' account and model; search leaves them out for Pi. */
const NOT_PI_ROWS: ReadonlySet<string> = new Set(['acct', 'kernelLogin', 'mainModel', 'mainEffort']);

/** The row that stands for one only Pi has, while another engine is picked: `background` for the account of a Pi that does the background work alone. */
export function rowInUse(id: string, vals: Vals, runtime: WireRuntimePublic | null): string {
  if (!vals.kernel || vals.kernel === 'pi') return id;
  if (id === 'chatModel') return 'mainModel';
  if (id === 'think') return 'mainEffort';
  if (id === 'svc') return vals.background === 'pi' && runtime?.routes.chat.ready ? 'background' : 'kcur';
  return id === 'apikey' && vals.acct !== 'api_key' ? 'kcur' : id;
}

/** Groups whose values come from agentd but for a block of config.json rows (`RowSource`); they turn read-only when the backend is down. */
export const NEEDS_AGENTD: RowGroup[] = ['kernel'];

/** Groups holding config.json rows; they turn read-only when the shell cannot read it, but for their blocks of agentd rows (`RowSource`). */
export const NATIVE_GROUPS: RowGroup[] = ['general', 'features', 'privacy', 'keys', 'about'];

export function isGroup(v: string | null | undefined): v is GroupId {
  return SETTING_GROUPS.some((g) => g.id === v);
}

export const DELETE_WHAT: Record<string, string> = {
  get wintext() { return i18next.t('settings:deleteWhat.wintext'); },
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
  permission: boolean;
}

type Section = keyof Resources['settings']['sections'];

/** A row settings.json does not have. Its title is `settings:rows.<id>`, or the shared label (plugins, common) it equals; its search words `settings:keywords.<id>`. */
type Raw = [id: string, group: RegEntry['group'], section: Section, label?: string];

/** In search order: such rows, and settings.json's by id; one of its rows not named here comes last. */
const RAW: (string | Raw)[] = [
  ['plugins.voice', 'features', 'chat', 'plugins:voice'],
  'mute', 'voice_volume', 'voiceOwnSounds', 'micDevice',
  ['tts', 'features', 'chat', 'settings:feature.rows.tts'],
  'uiLang',
  'replyLang',
  ['speakWhen', 'features', 'chat', 'settingsItems:items.proactive_speech'],
  ['quiet_hours', 'features', 'chat'],
  'n_done', 'n_appr', 'n_err', 'n_brief', 'n_remind', 'sysnotify',
  ['approvalMode', 'kernel', 'act'],
  ['k_ask', 'kernel', 'act'],
  'personaQuestions', 'webAccess',
  ['plugins.computer_use', 'features', 'act', 'plugins:computer_use'],
  'desktopReview', 'actMarks',
  ['plugins.screen_live', 'features', 'act', 'plugins:screen_live'],
  'liveAppearance', 'liveModel', 'liveEffort', 'liveResponseSeconds', 'liveStallCount', 'liveScope', 'liveOpenMic',
  ['plugins.personal_agent', 'features', 'act', 'plugins:personal_agent'],
  ['scope', 'features', 'act'],
  ['plugins.external_access', 'features', 'act', 'plugins:external_access'],
  ['plugins.game_dailies', 'features', 'act', 'plugins:game_dailies'],
  ['dailiesGame', 'features', 'act'],
  ['dailiesProgress', 'features', 'act'],
  ['dailiesEndfield', 'features', 'act'],
  ['dailiesFolder', 'features', 'act'],
  ['dailiesConfig', 'features', 'act'],
  ['dailiesArknights', 'features', 'act'],
  ['maaProgram', 'features', 'act'],
  ['maaConfig', 'features', 'act'],
  ['maaTasks', 'features', 'act'],
  ['maaStage', 'features', 'act'],
  ['maaServer', 'features', 'act'],
  ['maaConnection', 'features', 'act'],
  ['maaAddress', 'features', 'act'],
  ['plugins.card_game', 'features', 'create', 'plugins:card_game'],
  ['plugins.water_play', 'features', 'create', 'plugins:water_play'],
  ['plugins.garment_pull', 'features', 'create', 'plugins:garment_pull'],
  ['plugins.motion_generation', 'features', 'create', 'plugins:motion_generation'],
  ['plugins.motion_capture', 'features', 'create', 'plugins:motion_capture'],
  ['plugins.dance', 'features', 'create', 'plugins:dance'],
  'danceCache',
  ['perms', 'privacy', 'permissions'],
  ['screenRecording', 'privacy', 'permissions'],
  ['accessibility', 'privacy', 'permissions'],
  ['microphone', 'privacy', 'permissions'],
  ['inputMonitoring', 'privacy', 'permissions'],
  ['automation', 'privacy', 'permissions'],
  ['browserAutomation', 'privacy', 'permissions'],
  ['notifications', 'privacy', 'permissions'],
  ['out', 'privacy', 'outbound'],
  ['plugins.watch_together', 'features', 'sense', 'plugins:watch_together'],
  ['watchWindow', 'features', 'sense'],
  ['plugins.screen_awareness', 'features', 'sense', 'plugins:screen_awareness'],
  'wintext', 'typing', 'bgshot',
  ['plugins.screen_reading', 'features', 'sense', 'plugins:screen_reading'],
  'shot',
  ['plugins.coding_sessions', 'features', 'sense', 'plugins:coding_sessions'],
  ['hooks', 'features', 'sense'],
  ['plugins.daily_brief', 'features', 'sense', 'plugins:daily_brief'],
  ['brief_weekly', 'features', 'sense'],
  ['briefHour', 'features', 'sense'],
  'keys', 'mask',
  ['exclude', 'features', 'sense'],
  'appTheme', 'winBg', 'glassAlpha', 'reduceMotion', 'uiZoom', 'uiSounds', 'capHide', 'switchTitle',
  ['plugins.light_ai', 'features', 'chat', 'plugins:light_ai'],
  ['kcur', 'kernel', 'engine'],
  ['kernel', 'kernel', 'engine'],
  ['acpAgent', 'kernel', 'engine'],
  ['svc', 'kernel', 'account'],
  ['apiBase', 'kernel', 'account'],
  ['apikey', 'kernel', 'account'],
  ['acct', 'kernel', 'account'],
  ['kernelLogin', 'kernel', 'account'],
  ['chatModel', 'kernel', 'model'],
  ['think', 'kernel', 'model'],
  ['mtest', 'kernel', 'model'],
  ['ctxWindow', 'kernel', 'model'],
  ['images', 'kernel', 'model'],
  ['reasoning', 'kernel', 'model'],
  ['mainModel', 'kernel', 'model'],
  ['mainEffort', 'kernel', 'model'],
  ['background', 'kernel', 'model'],
  ['maxCost', 'kernel', 'run'],
  ['runsrc', 'kernel', 'run'],
  ['piTools', 'kernel', 'run'],
  ['capUsd', 'kernel', 'usageLimit'],
  ['capTokens', 'kernel', 'usageLimit'],
  ['workspace', 'kernel', 'run'],
  ['exe', 'kernel', 'run'],
  'voiceProvider', 'voiceModelSource', 'voiceUnload', 'voiceSaveMemory', 'voicePhrasing', 'voiceInlineSounds',
  ['svc_tts', 'features', 'chat', 'settingsItems:items.voice_provider'],
  ['svc_motion', 'features', 'create'],
  'motionModel', 'motionBackend', 'motionSteps', 'motionTextWeight', 'motionPathWeight',
  ['motionToken', 'features', 'create'],
  ['svc_mocap', 'features', 'create'],
  ['mocapToken', 'features', 'create'],
  ['svc_llm', 'kernel', 'account'],
  'hk_ptt', 'hk_talk', 'hk_quick', 'hk_look', 'hk_hide', 'hk_pass', 'hk_wheel', 'hk_sel',
  'archive',
  ['datadir', 'privacy', 'retention'],
  ['delrecent', 'features', 'sense'],
  ['delact', 'features', 'sense'],
  ['reset', 'about', 'troubleshooting'],
  ['delall', 'privacy', 'delete'],
  ['ver', 'about', 'about'],
  'update', 'updateChannel', 'login',
  ['desktopShortcut', 'general', 'startup'],
  'errorReports',
  ['copydiag', 'about', 'troubleshooting'],
  ['logdir', 'about', 'troubleshooting'],
  ['onb', 'about', 'troubleshooting'],
  ['fonts', 'about', 'troubleshooting'],
  'dev',
  ['agentd', 'about', 'troubleshooting'],
  ['devparams', 'about', 'troubleshooting'],
  ['look-scale', 'render', 'quality', 'settingsGroups:character.size'],
  ['look-ground', 'render', 'quality', 'settingsGroups:character.ground'],
  'beh.stay', 'beh.framing', 'beh.depth', 'avatar_click', 'rnd.fps', 'beh.window', 'beh.inertia', 'beh.watch', 'beh.mouse', 'beh.touch',
  'beh.pinch', 'beh.greet', 'beh.moods', 'beh.face', 'beh.faceLife', 'beh.fanStickers', 'beh.rail', 'beh.mood', 'beh.visitor', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint', 'beh.danceBar', 'rnd.yaw', 'rnd.pitch',
  'rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outfield', 'rnd.outfieldClock', 'rnd.line', 'rnd.lineWidth', 'rnd.outline', 'rnd.highlight', 'rnd.eyeHighlight', 'rnd.rim', 'rnd.rimShadow', 'rnd.footShade', 'rnd.shadeColor', 'rnd.shade', 'rnd.grading', 'rnd.emission', 'rnd.glow', 'rnd.materialEffects', 'rnd.filter', 'rnd.faceShadow', 'rnd.ground', 'rnd.weather', 'rnd.batt', 'rnd.scale', 'rnd.autoScale', 'rnd.detail',
  'rnd.texLimit', 'rnd.selfShadow', 'rnd.lights', 'rnd.bloom', 'rnd.particles', 'rnd.aa', 'rnd.shadow', 'rnd.texture', 'rnd.quality', 'rnd.sharpen',
  'beh.physics', 'beh.wind', 'beh.importedPhysics', 'beh.clothLightness', 'beh.mmdSwing', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround', 'cardSounds', 'cardMusic', 'cardVolume', 'waterVolume', 'soundOutput', 'rnd.zoom', 'rnd.sway',
  'rnd.closeup', 'rnd.track', 'danceVolume', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise',
  'rnd.bustCover', 'rnd.bustEdge', 'rnd.bustWindow', 'rnd.bustScene', 'rnd.bustDepth', 'rnd.bustTurn', 'rnd.bustBody', 'rnd.bustReach', 'rnd.bustHand',
  ['about-you', '@memory', 'memoryProfile'],
];

const TABLE: ReadonlyMap<string, Raw> = new Map(SETTINGS.flatMap((s): [string, Raw][] => {
  if (!s.page) return [];
  const [group, section] = s.page.split('/') as [RegEntry['group'], Section];
  return [[s.id, [s.id, group, section, s.title ?? itemKey(s.key)]]];
}));

const DELETES = new Set([...SETTINGS.filter((s) => s.revoke).map((s) => s.id), 'delrecent', 'delact', 'delall']);

/** Troubleshooting tools and how the AI engine is wired up. A row whose effect the user sees, hears or pays for is not one of them. */
export const DEV_ROWS: ReadonlySet<string> = new Set(['piTools', 'agentd', 'devparams', 'runsrc', 'exe', 'apiBase', 'logdir']);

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
  permission: section === 'permissions' && id !== 'perms',
}));

const BY_ID: ReadonlyMap<string, RegEntry> = new Map(REGISTRY.map((r) => [r.id, r]));

/** Values another row's control sets: a name in notices and in the restart and reset lists, no search result of their own. */
const OTHER_LABEL: Readonly<Record<string, string>> = {
  get piProvider() {
    return i18next.t('settings:rows.svc');
  },
  get backgroundModel() {
    return i18next.t('settings:rows.background');
  },
  get proactive() {
    return i18next.t('settingsItems:items.interaction_preset');
  },
  get speakUp() {
    return i18next.t('settingsItems:items.proactive_speech');
  },
  get agent_sessions() {
    return i18next.t('plugins:coding_sessions');
  },
  // The voice card's services, as servicesDraft's serviceName names them.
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
  return r ? r.label : (OTHER_LABEL[id] ?? id);
}

/** Setting keys with no row of their own, by the row whose control writes them: a link, a highlight or a group lookup lands there. */
const WRITTEN_BY: Readonly<Record<string, string>> = {
  agent_sessions: 'plugins.coding_sessions',
  proactive: 'speakWhen',
  speakUp: 'speakWhen',
  backgroundModel: 'background',
  ...Object.fromEntries(PADS.map(({ pitch, yaw }) => [pitch, yaw])),
};

export const rowOf = (id: string): string => WRITTEN_BY[id] ?? id;

/** The rows a plug-in's card on 功能 holds under 细项 first, before those plugins.json gives it (its switch is the card itself). */
const CARD_ROWS: Readonly<Partial<Record<PluginId, readonly string[]>>> = {
  light_ai: ['speakWhen', 'quiet_hours', 'scope'],
  voice: ['mute', 'voice_volume', 'voiceOwnSounds', 'micDevice', 'tts', 'svc_tts', 'voiceProvider', 'voiceModelSource', 'voiceUnload', 'voiceSaveMemory', 'voicePhrasing', 'voiceInlineSounds', 'svc_tts_api', 'svc_tts_openai', 'svc_tts_breeze'],
  screen_reading: ['shot'],
  computer_use: ['shot', 'desktopReview', 'actMarks'],
  screen_live: ['actMarks', 'liveAppearance', 'liveModel', 'liveEffort', 'liveResponseSeconds', 'liveStallCount', 'liveScope', 'liveOpenMic'],
  watch_together: ['watchWindow'],
  motion_generation: ['svc_motion'],
  motion_capture: ['svc_mocap'],
  dance: ['danceCache'],
  game_dailies: ['dailiesGame', 'dailiesProgress', 'dailiesEndfield', 'dailiesFolder', 'dailiesConfig', 'dailiesArknights', 'maaProgram', 'maaConfig', 'maaTasks', 'maaStage', 'maaServer', 'maaConnection', 'maaAddress'],
};

/** Rows a plug-in owns: its card's rows, the `<group>.<row>` entries of its `web.settings` in protocol/plugins/plugins.json (a dotless entry names a group), and those of other groups that work for it alone. */
const ROW_PLUGIN: Readonly<Record<string, PluginId>> = {
  ...Object.fromEntries(Object.entries(CARD_ROWS).reverse().flatMap(([p, rows]) => (rows ?? []).map((id) => [id, p as PluginId]))),
  ...Object.fromEntries(['acpAgent', 'acct', 'kernelLogin', 'personaQuestions', 'mainModel', 'mainEffort', 'background', 'backgroundModel'].map((id) => [id, 'light_ai' as const])),
  ...Object.fromEntries(SETTINGS.filter((s) => s.page === 'keys/dance' || s.id.startsWith('hk_song_')).map((s) => [s.id, 'dance' as const])),
  'beh.danceBar': 'dance', cardSounds: 'card_game', cardMusic: 'card_game', cardVolume: 'card_game', waterVolume: 'water_play',
  ...Object.fromEntries(PLUGINS.flatMap((p) => (p.web.settings as readonly string[]).flatMap((s) => (s.includes('.') ? [[s.slice(s.indexOf('.') + 1), p.id]] : [])))),
};

/** A plug-in's own rows without its switch: those under its card, then the rest plugins.json gives it. */
export function featureRows(p: PluginId): string[] {
  const elsewhere = Object.entries(ROW_PLUGIN).filter(([id, owner]) => owner === p && !(id in WRITTEN_BY) && groupOf(id) != null).map(([id]) => id);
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

export function engineAccount({ kernel, acpAgent, acct }: Vals) {
  const isAcp = kernel === 'acp';
  const dsh = isAcp && acpAgent === 'deepseek-harness';
  const acctShown = kernel === 'codex' || kernel === 'claude' || dsh;
  const login = dsh ? acct === 'existing_login' : isAcp ? !!acpAgent : acct !== 'api_key';
  return { isAcp, dsh, acctShown, login, keyed: acctShown && acct === 'api_key' };
}

export const localExecutable = ({ kernel, runsrc }: Vals) => kernel === 'codex' || kernel === 'claude' || (kernel === 'pi' && runsrc === 'local');
const compatible = (v: Vals) => v.svc === 'compatible';
const DRAWN_WHEN: Readonly<Record<string, (v: Vals) => boolean>> = {
  desktopShortcut: () => getBridge().capabilities.desktopShortcut,
  uiSounds: hasUiSounds,
  acpAgent: (v) => v.kernel === 'acp',
  acct: (v) => engineAccount(v).acctShown,
  apikey: (v) => v.kernel === 'pi' ? !!v.svc && v.svc !== 'chatgpt' : engineAccount(v).keyed,
  kernelLogin: (v) => engineAccount(v).login,
  exe: localExecutable,
  apiBase: (v) => v.svc === 'anthropic' || v.svc === 'openai',
  svc_llm: compatible,
  ctxWindow: compatible,
  images: compatible,
  reasoning: compatible,
  think: (v) => compatible(v) ? v.reasoning === true : !!v.chatModel,
};

/** Match the text first so the palette reads the engine or permissions only for a matching query. */
export function matchingSettings(q: string): RegEntry[] {
  const needle = q.trim().toLowerCase();
  return needle ? REGISTRY.filter((r) => `${r.label} ${r.section} ${r.keywords}`.toLowerCase().includes(needle)) : [];
}

type ServiceModes = Record<'motion' | 'mocap', Pick<RuntimeService, 'mode'>>;

const ENDFIELD_ROWS: ReadonlySet<string> = new Set(['dailiesEndfield', 'dailiesFolder', 'dailiesConfig']);
const ARKNIGHTS_ROWS: ReadonlySet<string> = new Set(['dailiesArknights', 'maaProgram', 'maaConfig', 'maaTasks', 'maaStage', 'maaServer', 'maaConnection', 'maaAddress']);
const MAA_STANDARD_ROWS: ReadonlySet<string> = new Set(['maaTasks', 'maaStage', 'maaServer']);
const MAA_WITH_ADDRESS: ReadonlySet<string> = new Set(['PlayCover', 'ADB']);

/** A disabled card and search list only the settings its chosen service will draw. */
export function featureRowShown(id: string, vals: Vals, services: ServiceModes | undefined, dailies?: DailiesResponse): boolean {
  if (id === 'voiceUnload') return vals.voiceProvider === VOICES.breeze.builtin || vals.voiceProvider === VOICES.gsv.builtin;
  if (id === 'voiceSaveMemory') return vals.voiceProvider === VOICES.breeze.builtin && hasCardMemory();
  if (id === 'voiceInlineSounds' || id === 'voicePhrasing') return voiceInterface(vals.voiceProvider) === 'breeze';
  if (id === 'motionToken' || id === 'mocapToken') {
    const mode = services?.[id === 'motionToken' ? 'motion' : 'mocap'].mode;
    return mode === 'url' || mode === 'local';
  }
  if (dailies) {
    if (ENDFIELD_ROWS.has(id)) return dailies.game === 'endfield';
    if (ARKNIGHTS_ROWS.has(id)) {
      if (dailies.game !== 'arknights') return false;
      if (MAA_STANDARD_ROWS.has(id)) return !dailies.arknights.config;
      if (id === 'maaAddress') return MAA_WITH_ADDRESS.has(dailies.arknights.connection);
    }
  }
  return id === 'svc_motion' || ROW_PLUGIN[id] !== 'motion_generation' || services?.motion.mode !== 'off';
}

export interface SearchState {
  errorReports?: boolean;
  dailies?: DailiesResponse;
}

export function searchSettings(rows: RegEntry[], vals: Vals, plugins: PluginState, dev: (id: string) => boolean, perms: readonly PermRow[], services: ServiceModes | undefined, state?: SearchState): RegEntry[] {
  const hidden = vals.kernel === 'pi' ? NOT_PI_ROWS : PI_ONLY_ROWS;
  return rows.filter(({ id, group, permission }) => SHOWN_WHEN[id]?.(vals) !== false && DRAWN_WHEN[id]?.(vals) !== false
    && (id !== 'errorReports' || state?.errorReports !== false)
    && (group !== 'features' || featureRowShown(id, vals, services, state?.dailies))
    && !hidden.has(id) && (vals.kernel || !NOT_PI_ROWS.has(id)) && rowShown(id, plugins, dev(id))
    && (!permission || perms.some((p) => p.kind === id && p.state !== 'loading' && p.state !== 'unsupported')));
}

/** The page a found row is on. */
export const entryTarget = ({ id, group }: RegEntry): NavTarget =>
  group === '@memory' ? { page: 'memory', view: 'about' }
    : group === '@mmd' ? { page: 'character', pane: 'mmd' }
      : group === 'features' ? { page: 'features', item: id } : { page: 'settings', group, item: id };

/** Rows another plug-in reads too: its card holds them as well, and either plug-in on is enough. */
const ROW_ALSO: Readonly<Partial<Record<string, PluginId>>> = { shot: 'computer_use', scope: 'light_ai', actMarks: 'screen_live' };

/** Rows that work while their plug-in is off: agentd clears Screen Awareness's records without starting it, and the exclusions hold for every feature that reads the screen. */
export const OFF_ROWS: ReadonlySet<string> = new Set(['exclude', 'delrecent', 'delact']);

/** Whether a row shows: its plug-in is on (or it is one of OFF_ROWS), and a developer row only in 开发者模式. Ids outside the registry count too. */
export function rowShown(id: string, plugins: PluginState, devMode: boolean): boolean {
  const p = ROW_PLUGIN[id];
  const also = ROW_ALSO[id];
  return (!p || OFF_ROWS.has(id) || plugins[p] || (!!also && plugins[also])) && (devMode || !DEV_ROWS.has(id));
}

/** The running switches, and those saved on that wait for the restart. */
export const pluginsSavedOn = (running: PluginState, vals: Readonly<Record<string, unknown>>): PluginState =>
  Object.fromEntries(PLUGINS.map((p) => [p.id, running[p.id] || vals[pluginKey(p.id)] === true])) as PluginState;

/** The plug-ins on: inside the settings page a switch saved on counts too; outside it, the running switches alone. */
export function usePluginsOn(): PluginState {
  const running = usePlugins();
  const vals = useContext(SettingsCtx)?.model.vals;
  return useMemo(() => (vals ? pluginsSavedOn(running, vals) : running), [running, vals]);
}

/** Whether developer rows show: in 开发者模式, and the one a link or fix button led to (`?item=`) outside it too. */
function useDevRow(): (id: string) => boolean {
  const devMode = useDevMode();
  const item = useContext(SettingsCtx)?.item;
  return useCallback((id: string) => devMode || id === item, [devMode, item]);
}

export function useRowShown(): (id: string) => boolean {
  const dev = useDevRow();
  const plugins = usePluginsOn();
  return useCallback((id: string) => rowShown(id, plugins, dev(id)), [plugins, dev]);
}

/** The plug-in that is off and owns the row, or null; null too for a developer row that does not show. */
export function useRowOff(): (id: string) => PluginId | null {
  const dev = useDevRow();
  const plugins = usePluginsOn();
  return useCallback((id: string) => {
    const p = ROW_PLUGIN[id];
    return p && !rowShown(id, plugins, true) && (dev(id) || !DEV_ROWS.has(id)) ? p : null;
  }, [plugins, dev]);
}

/** 「<plug-in>」已关闭, and the group its switch is in. */
export function pluginOffText(p: PluginId): string {
  const sw = pluginKey(p);
  return i18next.t('settings:controls.pluginOff', { plugin: labelOf(sw), group: i18next.t('common:nav.features') });
}
