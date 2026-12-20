// What each plug-in adds elsewhere while it is on, as the pages, keys and menus that check its switch do; and its node's icon.
import type { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { keyText } from '../../bridge/platformText';
import i18next, { tKey } from '../../i18n';
import type { PluginId } from '../../shell/plugins';
import type { FeatureIconName } from '../../ui/game';
import type { RuntimeView } from '../settings/ctx';

type Place = 'chat' | 'memory' | 'home' | 'tasks' | 'dailyReport' | 'operator' | 'settings' | 'dance' | 'palette' | 'ring' | 'dock' | 'quick' | 'hotkey' | 'topbar' | 'elsewhere';

/** Pages take their nav name; the desktop and shell places their own. */
const PAGES: ReadonlySet<Place> = new Set(['chat', 'memory', 'home', 'tasks', 'dailyReport', 'operator', 'settings', 'dance']);

const placeText = (p: Place) => (PAGES.has(p) ? tKey(`common:nav.${p}`) : tKey(`settings:featureBoard.place.${p}`));

/** Per plug-in: the place, then the key of what it adds there (`settings:featureBoard.entry.<plug-in>.<key>`). */
const WHERE: Readonly<Record<PluginId, ReadonlyArray<[Place, string]>>> = {
  light_ai: [['chat', 'page'], ['memory', 'profile'], ['home', 'keys'], ['ring', 'ring'], ['palette', 'palette']],
  voice: [['chat', 'mic'], ['operator', 'pane'], ['quick', 'quick'], ['dock', 'dock'], ['home', 'stop'], ['hotkey', 'hotkey']],
  screen_awareness: [['memory', 'tabs'], ['home', 'key'], ['ring', 'ring'], ['dailyReport', 'brief']],
  screen_reading: [['home', 'home'], ['dock', 'dock'], ['quick', 'quick'], ['palette', 'palette'], ['hotkey', 'hotkey']],
  daily_brief: [['dailyReport', 'page'], ['home', 'keys'], ['memory', 'projects']],
  coding_sessions: [['tasks', 'group'], ['tasks', 'editor'], ['dailyReport', 'brief']],
  personal_agent: [['tasks', 'tasks'], ['chat', 'attach'], ['home', 'home'], ['palette', 'palette']],
  harness_bridge: [['settings', 'kernel'], ['palette', 'palette']],
  computer_use: [['topbar', 'banner'], ['elsewhere', 'none']],
  external_access: [['home', 'count'], ['elsewhere', 'none']],
  motion_generation: [['operator', 'tab'], ['ring', 'ring'], ['palette', 'palette']],
  motion_capture: [['dance', 'page'], ['ring', 'ring'], ['palette', 'palette']],
  dance: [['operator', 'rail'], ['ring', 'ring'], ['elsewhere', 'drop'], ['palette', 'palette']],
  card_game: [['ring', 'ring']],
  screen_live: [['ring', 'ring']],
};

/** The places a plug-in adds to; none for one the table does not know (the user's own). */
export function entriesOf(id: string): Array<{ place: string; what: string }> {
  // `{{key}}`: 派发任务's shortcut, as the shell's platform spells it.
  return (WHERE[id as PluginId] ?? []).map(([place, key]) => ({ place: placeText(place), what: tKey(`settings:featureBoard.entry.${id}.${key}`, { key: keyText('⌘N') }) }));
}

/** Each plug-in's game icon on its node and its size there (the details' block draws it a third larger). */
const ICON: Readonly<Record<PluginId, [FeatureIconName, number]>> = {
  light_ai: ['sns_icon_chat', 24],
  voice: ['icon_profile_voice', 34],
  screen_awareness: ['icon_explore', 24],
  screen_reading: ['icon_magnifier', 20],
  daily_brief: ['btn_hubdata', 24],
  coding_sessions: ['icon_dialogue', 24],
  personal_agent: ['mission_icon', 24],
  harness_bridge: ['btn_techtree', 24],
  computer_use: ['icon_mouseinfo', 30],
  external_access: ['charfomation_icon', 24],
  motion_generation: ['icon_btn_lv3_rotation', 24],
  motion_capture: ['icon_settings_video', 24],
  dance: ['icon_jump_btn_character', 24],
  card_game: ['game_tool_icon', 24],
  screen_live: ['icon_common_live', 24],
};

/** A plug-in the table does not know (the user's own) has the magnifier. */
export const iconOf = (id: string): [FeatureIconName, number] => ICON[id as PluginId] ?? ['icon_magnifier', 20];

export const effectOf = (id: string): string => (id in ICON ? tKey(`settings:featureBoard.effect.${id}`) : '');

export const nameOf = (id: string): string => (id in ICON ? i18next.t(`plugins:${id as PluginId}`) : id);

/** What a plug-in costs, in words. A model-billed one runs on the AI engine's account: the user's own account and quota while the
 *  engine signs in by itself (`/character/runtime` auth_source existing_login or product_login), billed by usage on an API key. */
export const costText = (cost: Exclude<(typeof PLUGINS)[number]['cost'], 'none'>, runtime: RuntimeView | null): string =>
  cost === 'model' && (runtime?.wire.auth_source === 'existing_login' || runtime?.wire.auth_source === 'product_login')
    ? i18next.t('settings:feature.cost.ownLogin')
    : i18next.t(`settings:feature.cost.${cost}`);
