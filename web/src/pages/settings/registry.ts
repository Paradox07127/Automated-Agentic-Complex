import { useCallback, useContext, useMemo } from 'react';
import { SERVICE_IDS } from '../../../../protocol/ui-bridge/shell.mts';
import { SettingsCtx } from './ctx';
import { ROUTES, routeIds } from './fields';
import { getBridge, type Capabilities } from '../../bridge';
import { SETTING_GROUPS, type GroupId } from '../../domain/pageTabs';
import { hasDesktopShortcut, windowsOnly } from '../../bridge/platformText';
import i18next, { tKey } from '../../i18n';
import type { Resources } from '../../../../protocol/i18n/resources';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { useDevMode } from '../../shell/devMode';
import { pluginKey, usePlugins, type PluginState } from '../../shell/plugins';
import type { KitGlyphName } from '../../ui/game';

// 角色与桌面, 功能, AI 引擎 and 隐私与数据 keep the ids 'behavior', 'perm', 'kernel' and 'privacy' that other pages and agentd actions link to.
const GROUP_IDS: GroupId[] = SETTING_GROUPS.map((g) => g.id);

export const DEFAULT_GROUP: GroupId = 'general';

export const GROUP_ICON: Record<GroupId, KitGlyphName> = {
  general: 'ui_main_menu_option_btn',
  behavior: 'charinfo_icon',
  render: 'icon_settings_video',
  perm: 'icon_settings_computer',
  kernel: 'hubdata',
  privacy: 'icon_settings_account',
  keys: 'icon_settings_key',
  about: 'icon_settings_other',
};

export const GROUP_LABEL: Record<string, string> = Object.defineProperties({}, Object.fromEntries(SETTING_GROUPS.map((g) => [g.id, { get: () => g.label, enumerable: true }])));

/** Rows that exist only while the kernel is Pi; search leaves them out for other kernels. */
export const PI_ONLY_ROWS: ReadonlySet<string> = new Set(['runsrc', 'piApproval', 'piTools', 'maxCost', 'svc', 'apiBase', 'chatModel', 'think', 'mtest', 'ctxWindow', 'maxOut', 'images', 'reasoning', 'svc_llm_presets']);

/** Rows of the other kernels' account and model; search leaves them out for Pi. */
export const NOT_PI_ROWS: ReadonlySet<string> = new Set(['acct', 'kernelLogin', 'mainModel', 'mainEffort']);

/** Groups whose values come from agentd but for a block of config.json rows (`RowSource`); they turn read-only when the backend is down. */
export const NEEDS_AGENTD: GroupId[] = ['kernel'];

/** Groups holding config.json rows; they turn read-only when the shell cannot read it, but for their blocks of agentd rows (`RowSource`). */
export const NATIVE_GROUPS: GroupId[] = ['general', 'perm', 'privacy', 'keys', 'about'];

export function isGroup(v: string | null | undefined): v is GroupId {
  return GROUP_IDS.includes(v as GroupId);
}

/** Rows edited as a draft and applied per section. */
export const DRAFT_SECTION: Record<string, string> = {
  kernel: 'kernel', runsrc: 'kernel', exe: 'kernel', workspace: 'kernel', acpAgent: 'kernel', acpLauncher: 'kernel', acct: 'kernel', provider: 'kernel', mainModel: 'kernel', mainEffort: 'kernel',
  ...Object.fromEntries(ROUTES.flatMap((p) => Object.values(routeIds(p)).map((id) => [id, 'kernel']))),
  maxCost: 'kernel', piApproval: 'kernel',
  svc: 'm_acct', piProvider: 'm_acct', apiBase: 'm_acct', chatModel: 'm_chat', ctxWindow: 'm_chat', maxOut: 'm_chat', images: 'm_chat', reasoning: 'm_chat', think: 'm_chat',
  ...Object.fromEntries(SERVICE_IDS.map((id) => [`svc_${id}`, id === 'llm' ? 'llm' : 'services'])),
};

/** Which group a draft section belongs to (the tab's draft mark). */
export const SECTION_GROUP: Record<string, GroupId> = { kernel: 'kernel', m_acct: 'kernel', m_chat: 'kernel', llm: 'kernel', services: 'perm' };

/** What a destructive switch removes, for the confirm text. */
export const DELETE_WHAT: Record<string, string> = {
  get wintext() { return i18next.t('settings:deleteWhat.wintext'); },
  get web() { return i18next.t('settings:deleteWhat.web'); },
  get typing() { return i18next.t('settings:deleteWhat.typing'); },
  get agent_sessions() { return i18next.t('settings:deleteWhat.agent_sessions'); },
  get shot() { return i18next.t('settings:deleteWhat.shot'); },
  get bgshot() { return i18next.t('settings:deleteWhat.shot'); },
};

/** Pages a search result can live on besides this one. */
type ElsewhereGroup = '@memory' | '@mmd';

/** One searchable setting. Groups starting with `@` live on another page. Restart marks come from the native schema. */
export interface RegEntry {
  id: string;
  group: GroupId | ElsewhereGroup;
  section: string;
  label: string;
  keywords: string;
  deletesData: boolean;
  /** Shown and found only while this plug-in is on. */
  plugin?: PluginId;
  /** Shown and found only in 开发者模式. */
  dev?: true;
}

type Section = keyof Resources['settings']['sections'];

/** A row's title is `settings:rows.<id>`, or the shared label (settingsItems, plugins, common) it equals; its search words `settings:keywords.<id>`. */
type Raw = [id: string, group: RegEntry['group'], section: Section, label?: string];

const RAW: Raw[] = [
  ['plugins.voice', 'perm', 'chat', 'plugins:voice'],
  ['mute', 'perm', 'chat'],
  ['voice_volume', 'perm', 'chat', 'settingsItems:items.voice_volume'],
  ['micDevice', 'perm', 'chat', 'settingsItems:items.mic_device'],
  ['tts', 'perm', 'chat', 'settings:feature.rows.tts'],
  ['uiLang', 'general', 'language', 'settingsItems:items.ui_language'],
  ['replyLang', 'general', 'language'],
  ['speakWhen', 'perm', 'chat', 'settingsItems:items.proactive_speech'],
  ['quiet_hours', 'perm', 'chat'],
  ['n_done', 'general', 'notifications', 'settingsItems:items.notify_done'],
  ['n_appr', 'general', 'notifications', 'settingsItems:items.notify_approval'],
  ['n_err', 'general', 'notifications', 'settingsItems:items.notify_error'],
  ['n_brief', 'general', 'notifications', 'settingsItems:items.notify_brief'],
  ['n_remind', 'general', 'notifications', 'settingsItems:items.notify_reminder'],
  ['sysnotify', 'general', 'notifications', 'settingsItems:items.system_notifications'],
  ['k_ask', 'kernel', 'act'],
  ['webAccess', 'kernel', 'act'],
  ['plugins.computer_use', 'perm', 'act', 'plugins:computer_use'],
  ['plugins.screen_live', 'perm', 'act', 'plugins:screen_live'],
  ['liveAppearance', 'perm', 'act', 'settingsItems:items.live_appearance'],
  ['liveModel', 'perm', 'act', 'settingsItems:items.live_provider'],
  ['liveScope', 'perm', 'act', 'settingsItems:items.live_scope'],
  ['plugins.personal_agent', 'perm', 'act', 'plugins:personal_agent'],
  ['scope', 'perm', 'act'],
  ['plugins.external_access', 'perm', 'act', 'plugins:external_access'],
  ['plugins.card_game', 'perm', 'act', 'plugins:card_game'],
  ['plugins.motion_generation', 'perm', 'create', 'plugins:motion_generation'],
  ['plugins.motion_capture', 'perm', 'create', 'plugins:motion_capture'],
  ['plugins.dance', 'perm', 'create', 'plugins:dance'],
  ['perms', 'privacy', 'permissions'],
  ['screenRecording', 'privacy', 'permissions'],
  ['accessibility', 'privacy', 'permissions'],
  ['microphone', 'privacy', 'permissions'],
  ['inputMonitoring', 'privacy', 'permissions'],
  ['automation', 'privacy', 'permissions'],
  ['browserAutomation', 'privacy', 'permissions'],
  ['notifications', 'privacy', 'permissions'],
  ['out', 'privacy', 'outbound'],
  ['plugins.screen_awareness', 'perm', 'sense', 'plugins:screen_awareness'],
  ['wintext', 'perm', 'sense'],
  ['web', 'perm', 'sense', 'settingsItems:items.share_page_text'],
  ['typing', 'perm', 'sense', 'settingsItems:items.share_typed_text'],
  ['actions', 'perm', 'sense', 'settingsItems:items.share_actions'],
  ['bgshot', 'perm', 'sense', 'settingsItems:items.share_background_screenshots'],
  ['plugins.screen_reading', 'perm', 'sense', 'plugins:screen_reading'],
  ['shot', 'perm', 'sense', 'settingsItems:items.share_screenshots'],
  ['plugins.coding_sessions', 'perm', 'sense', 'plugins:coding_sessions'],
  ['hooks', 'perm', 'sense'],
  ['plugins.daily_brief', 'perm', 'sense', 'plugins:daily_brief'],
  ['brief_weekly', 'perm', 'sense'],
  ['briefHour', 'perm', 'sense'],
  ['keys', 'privacy', 'masking', 'settingsItems:items.sense_input_counts'],
  ['mask', 'privacy', 'masking', 'settingsItems:items.redact_sensitive'],
  ['exclude', 'perm', 'sense'],
  ['appTheme', 'general', 'appearance', 'settingsItems:items.app_theme'],
  ['winBg', 'general', 'appearance', 'settingsItems:items.window_background'],
  ['glassAlpha', 'general', 'appearance', 'settingsItems:items.window_glass_alpha'],
  ['reduceMotion', 'general', 'appearance', 'settingsItems:items.reduce_motion'],
  ['uiZoom', 'general', 'appearance', 'settingsItems:items.ui_zoom'],
  ['capHide', 'general', 'desktop', 'settingsItems:items.hide_on_screen_capture'],
  ['switchTitle', 'general', 'desktop', 'settingsItems:items.switch_title'],
  ['plugins.light_ai', 'perm', 'chat', 'plugins:light_ai'],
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
  ['voiceProvider', 'perm', 'chat', 'settings:feature.rows.voiceProvider'],
  ['gsvVariant', 'perm', 'chat', 'settingsItems:items.gsv_variant'],
  ['voiceModelSource', 'perm', 'chat', 'settingsItems:items.voice_model_source'],
  ['voiceInlineSounds', 'perm', 'chat', 'settingsItems:items.voice_inline_sounds'],
  ['svc_tts', 'perm', 'chat', 'settingsItems:items.voice_provider'],
  ['svc_motion', 'perm', 'create'],
  ['motionBackend', 'perm', 'create'],
  ['motionAmbient', 'perm', 'create'],
  ['motionSteps', 'perm', 'create'],
  ['motionTextWeight', 'perm', 'create'],
  ['motionPathWeight', 'perm', 'create'],
  ['motionToken', 'perm', 'create'],
  ['svc_mocap', 'perm', 'create'],
  ['mocapToken', 'perm', 'create'],
  ['svc_llm', 'kernel', 'account'],
  ['svc_llm_presets', 'kernel', 'account', 'settingsGroups:engineSteps.localPreset.title'],
  ['hk_ptt', 'perm', 'chat', 'settingsItems:items.voice_hotkey'],
  ['hk_talk', 'perm', 'chat', 'settingsItems:items.hotkey_talk'],
  ['hk_quick', 'keys', 'globalShortcuts', 'settingsItems:items.hotkey_quick_input'],
  ['hk_look', 'perm', 'sense', 'settingsItems:items.hotkey_look'],
  ['hk_hide', 'keys', 'globalShortcuts', 'settingsItems:items.hotkey_toggle_avatar'],
  ['hk_pass', 'keys', 'globalShortcuts', 'settingsItems:items.hotkey_click_through'],
  ['hk_wheel', 'keys', 'globalShortcuts', 'settingsItems:items.hotkey_radial_menu'],
  ['hk_sel', 'perm', 'sense', 'settingsItems:items.hotkey_selection'],
  ['hk_cmdk', 'keys', 'inWindow', 'common:nav.quickSearch'],
  ['archive', 'privacy', 'retention'],
  ['datadir', 'privacy', 'retention'],
  ['delrecent', 'perm', 'sense'],
  ['delact', 'perm', 'sense'],
  ['reset', 'about', 'troubleshooting'],
  ['delall', 'privacy', 'delete'],
  ['ver', 'about', 'about'],
  ['update', 'about', 'about', 'settingsItems:items.auto_update_check'],
  ['updateChannel', 'about', 'about', 'settingsItems:items.update_channel'],
  ['login', 'general', 'startup', 'settingsItems:items.launch_at_login'],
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
  ['beh.stay', 'behavior', 'common', 'settingsItems:items.stay_mode'],
  ['beh.framing', 'behavior', 'common', 'settingsItems:items.framing'],
  ['avatar_click', 'behavior', 'common', 'settingsItems:items.avatar_click'],
  ['rnd.fps', 'render', 'quality', 'settingsItems:items.render_fps'],
  ['beh.sit', 'behavior', 'windowInteraction', 'settingsItems:items.sit_on_windows'],
  ['beh.push', 'behavior', 'windowInteraction', 'settingsItems:items.allow_window_push'],
  ['beh.lean', 'behavior', 'windowInteraction', 'settingsItems:items.lean_on_edges'],
  ['beh.inertia', 'behavior', 'windowInteraction', 'settingsItems:items.drag_inertia'],
  ['beh.watch', 'behavior', 'expression', 'settingsItems:items.render_facing_mode'],
  ['beh.mouse', 'behavior', 'touch', 'settingsItems:items.look_at_cursor'],
  ['beh.touch', 'behavior', 'touch', 'character:rows.touch.title'],
  ['beh.pinch', 'behavior', 'touch', 'settingsItems:items.cheek_pinch'],
  ['beh.greet', 'behavior', 'touch', 'settingsItems:items.greet_on_resume'],
  ['beh.mood', 'behavior', 'expression', 'settingsItems:items.state_affects_behavior'],
  ['beh.face', 'behavior', 'expression', 'settingsItems:items.speech_expressions'],
  ['beh.rail', 'behavior', 'overlays', 'settingsItems:items.desktop_presence'],
  ['beh.bubble', 'behavior', 'overlays', 'settingsItems:items.desktop_bubble'],
  ['beh.bubbleOpacity', 'behavior', 'overlays', 'settingsItems:items.desktop_bubble_opacity'],
  ['beh.hint', 'behavior', 'overlays', 'settingsItems:items.desktop_hover_hints'],
  ['rnd.yaw', 'render', 'camera', 'character:rows.camera.title'],
  ['rnd.pitch', 'render', 'camera', 'settingsItems:items.render_camera_pitch'],
  ['rnd.lightYaw', 'render', 'light', 'character:rows.light.title'],
  ['rnd.lightPitch', 'render', 'light', 'settingsItems:items.render_light_pitch'],
  ['rnd.lightStrength', 'render', 'light', 'settingsItems:items.render_light_strength'],
  ['rnd.outline', 'render', 'light', 'settingsItems:items.render_outline'],
  ['rnd.ground', 'render', 'quality', 'settingsItems:items.render_ground_shadow'],
  ['rnd.dof', 'render', 'shadow', 'settingsItems:items.render_dof'],
  ['rnd.weather', 'render', 'weather', 'settingsItems:items.render_weather'],
  ['rnd.weatherLevel', 'render', 'weather', 'settingsItems:items.render_weather_intensity'],
  ['rnd.batt', 'render', 'quality', 'settingsItems:items.battery_low_fps'],
  ['rnd.scale', 'render', 'quality', 'settingsItems:items.render_scale'],
  ['rnd.detail', 'render', 'quality', 'settingsItems:items.render_model_detail'],
  ['rnd.texLimit', 'render', 'quality', 'settingsItems:items.render_texture_limit'],
  ['rnd.selfShadow', 'render', 'quality', 'settingsItems:items.render_self_shadow'],
  ['rnd.lights', 'render', 'quality', 'settingsItems:items.render_extra_lights'],
  ['rnd.bloom', 'render', 'quality', 'settingsItems:items.render_bloom'],
  ['rnd.particles', 'render', 'quality', 'settingsItems:items.render_particles'],
  ['rnd.aa', 'render', 'quality', 'settingsItems:items.render_aa'],
  ['rnd.shadow', 'render', 'quality', 'settingsItems:items.render_shadow'],
  ['rnd.texture', 'render', 'quality', 'settingsItems:items.render_texture_filter'],
  ['rnd.quality', 'render', 'quality', 'settingsItems:items.render_quality'],
  ['rnd.sharpen', 'render', 'quality', 'settingsItems:items.render_sharpen'],
  ['beh.physics', 'behavior', 'expression', 'settingsItems:items.render_secondary_motion'],
  ['beh.importedPhysics', 'behavior', 'expression', 'settingsItems:items.render_imported_physics'],
  ['beh.clothLightness', 'behavior', 'expression', 'settingsItems:items.render_cloth_lightness'],
  ['beh.steps', 'behavior', 'expression', 'settingsItems:items.step_sounds'],
  ['beh.stepsVolume', 'behavior', 'expression', 'settingsItems:items.step_sounds_volume'],
  ['beh.stepsGround', 'behavior', 'expression', 'settingsItems:items.step_sounds_ground'],
  ['rnd.zoom', 'render', 'camera', 'settingsItems:items.render_camera_zoom'],
  ['rnd.sway', 'render', 'camera', 'settingsItems:items.render_camera_sway'],
  ['rnd.closeup', 'render', 'camera', 'settingsItems:items.render_camera_auto_closeup'],
  ['rnd.track', '@mmd', 'mmd', 'settingsItems:items.render_camera_track'],
  ['rnd.bustYaw', 'render', 'camera', 'settingsItems:items.bust_camera_yaw'],
  ['rnd.bustPitch', 'render', 'camera', 'settingsItems:items.bust_camera_pitch'],
  ['rnd.bustDistance', 'render', 'camera', 'settingsItems:items.bust_camera_distance'],
  ['rnd.bustFov', 'render', 'camera', 'settingsItems:items.bust_camera_fov'],
  ['rnd.bustHead', 'render', 'camera', 'settingsItems:items.bust_head'],
  ['rnd.bustSize', 'render', 'camera', 'settingsItems:items.bust_size'],
  ['rnd.bustRise', 'render', 'camera', 'settingsItems:items.bust_rise'],
  ['rnd.bustCover', 'render', 'camera', 'settingsItems:items.bust_cover_taskbar'],
  ['rnd.bustEdge', 'render', 'camera', 'settingsItems:items.bust_edge'],
  ['about-you', '@memory', 'memoryProfile'],
];

const DELETES = new Set(['wintext', 'web', 'typing', 'agent_sessions', 'shot', 'bgshot', 'delrecent', 'delact', 'delall']);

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

export const REGISTRY: RegEntry[] = RAW.map(([id, group, section, label = `settings:rows.${id}`]) => {
  const plugin = ROW_PLUGIN[id];
  return {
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
    ...(plugin ? { plugin } : {}),
    ...(DEV_ROWS.has(id) ? { dev: true as const } : {}),
  };
});

const BY_ID: ReadonlyMap<string, RegEntry> = new Map([...REGISTRY].reverse().map((r) => [r.id, r]));

/** Rows that name macOS or its parts: their label and keywords on the Windows shell. */
const WINDOWS_TEXT: Readonly<Record<string, Pick<RegEntry, 'label' | 'keywords'>>> = {
  'rnd.bustCover': {
    get label() {
      return i18next.t('settingsItems:itemsWindows.bust_cover_taskbar');
    },
    get keywords() {
      return i18next.t('settings:keywordsWindows.rnd.bustCover');
    },
  },
  ver: {
    get label() {
      return i18next.t('settings:rows.ver');
    },
    get keywords() {
      return i18next.t('settings:keywordsWindows.ver');
    },
  },
};

function onShell(r: RegEntry): RegEntry {
  const text = windowsOnly(WINDOWS_TEXT[r.id]);
  return text ? { ...r, ...text } : r;
}

/** Values another row's control sets (acpAgent's, svc's, a gated kernel's pick, 主动交互's level, 读取窗口文本's detail, a band's own reading): a name in
 *  the draft, restart and reset lists, no search result of their own. */
const DRAFT_LABEL: Readonly<Record<string, string>> = {
  get acpLauncher() {
    return i18next.t('settings:draftLabel.acpLauncher');
  },
  get piProvider() {
    return i18next.t('settings:draftLabel.piProvider');
  },
  get 'plugins.harness_bridge'() {
    return i18next.t('plugins:harness_bridge');
  },
  get proactive() {
    return i18next.t('settingsItems:items.interaction_preset');
  },
  get grain() {
    return i18next.t('settingsItems:items.screen_context_level');
  },
  get agent_sessions() {
    return i18next.t('plugins:coding_sessions');
  },
  // The voice card's services other than svc_tts, as servicesDraft's SERVICE_NAME names them.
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
  return r ? onShell(r).label : (DRAFT_LABEL[id] ?? id);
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

/** The row on screen that holds this setting. */
export const rowOf = (id: string): string => WRITTEN_BY[id] ?? id;

/** The rows each plug-in's card on 功能 holds under 细项 (its switch is the card itself). */
const CARD_ROWS: Readonly<Partial<Record<PluginId, readonly string[]>>> = {
  light_ai: ['speakWhen', 'quiet_hours'],
  voice: ['mute', 'voice_volume', 'micDevice', 'tts', 'svc_tts', 'voiceProvider', 'gsvVariant', 'voiceModelSource', 'voiceInlineSounds', 'svc_tts_api', 'svc_tts_openai', 'svc_tts_breeze'],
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

/** A plug-in's own rows, its switch left out: those under its card's 细项 on 功能, then the rest plugins.json gives it (hot keys,
 *  its records, the kernel's). `groupOf` says where each one is drawn: 'perm' on 功能, the kernel's on AI 引擎. */
export function featureRows(p: PluginId): string[] {
  const elsewhere = Object.entries(ROW_PLUGIN).filter(([id, owner]) => owner === p && groupOf(id) != null).map(([id]) => id);
  return [...new Set([...(CARD_ROWS[p] ?? []), ...elsewhere])];
}

/** The plug-in whose card on 功能 holds a row or is that switch; null for a row of 设置. Of a row on two cards (ROW_ALSO), the
 *  second while it alone is `on`. */
export function cardOf(id: string, on?: (id: PluginId) => boolean): PluginId | null {
  const row = rowOf(id);
  const owner = CARD_OWNER.get(row) ?? null;
  const also = ROW_ALSO[row];
  return on && owner && also && !on(owner) && on(also) ? also : owner;
}

export function groupOf(id: string): GroupId | null {
  const g = BY_ID.get(rowOf(id))?.group;
  return g && isGroup(g) ? g : null;
}

/** cardOf's answers: each plug-in's switch, then the rows on 功能, each under the plug-in plugins.json gives it to, else the first that lists it. */
const CARD_OWNER: ReadonlyMap<string, PluginId> = (() => {
  const m = new Map<string, PluginId>(PLUGINS.map((p) => [pluginKey(p.id), p.id]));
  for (const p of PLUGINS) for (const row of featureRows(p.id)) if (!m.has(row) && groupOf(row) === 'perm') m.set(row, ROW_PLUGIN[row] ?? p.id);
  return m;
})();

/** Rows their group draws only under a condition the other gates do not cover; search lists them only while it holds. */
export const DRAWN_WHEN: Readonly<Record<string, (value: (id: string) => unknown) => boolean>> = {
  desktopShortcut: () => hasDesktopShortcut(),
  'look-scale': () => getBridge().capabilities.avatar,
  'render-load': () => getBridge().capabilities.avatar,
  acpAgent: (value) => value('kernel') === 'acp',
  apiBase: (value) => !['chatgpt', 'deepseek', 'xai', 'pi_catalog', 'compatible'].includes(String(value('svc') ?? 'chatgpt')),
};

/** Case-insensitive match on label, section and keywords. */
export function searchSettings(q: string): RegEntry[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  return REGISTRY.map(onShell).filter((r) => `${r.label} ${r.section} ${r.keywords}`.toLowerCase().includes(needle));
}

type HelperBit = 'helperPushToTalk' | 'helperWindowText' | 'helperTypedText' | 'helperActionTimeline' | 'helperSelectedText';

/** Rows whose feature needs platform helper ops: the capability bit that says the running helper has them. */
const ROW_HELPER: Readonly<Record<string, HelperBit>> = {
  hk_ptt: 'helperPushToTalk', hk_talk: 'helperPushToTalk', micDevice: 'helperPushToTalk', wintext: 'helperWindowText',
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

/** The plug-ins on: inside the settings page a switch saved on counts too, as its Band does; outside it, the running switches alone. */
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
  // Every plug-in's switch is a registry row in a settings group.
  return i18next.t('settings:controls.pluginOff', { plugin: labelOf(sw), group: GROUP_LABEL[groupOf(sw)!]! });
}

/** Whether the row's feature needs helper ops the running helper has not got. */
export function helperLacks(id: string, caps: Readonly<Pick<Capabilities, HelperBit>>): boolean {
  const bit = ROW_HELPER[id];
  return bit != null && !caps[bit];
}

export function useHelperLacks(): (id: string) => boolean {
  const caps = getBridge().capabilities;
  return useCallback((id: string) => helperLacks(id, caps), [caps]);
}
