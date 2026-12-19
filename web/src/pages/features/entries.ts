// What each plug-in adds elsewhere while it is on, as the pages, keys and menus that check its switch do; and its node's icon.
import i18next, { tKey } from '../../i18n';
import type { PluginId } from '../../shell/plugins';
import type { IconName } from '../../ui';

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
  return (WHERE[id as PluginId] ?? []).map(([place, key]) => ({ place: placeText(place), what: tKey(`settings:featureBoard.entry.${id}.${key}`) }));
}

const ICON: Readonly<Record<PluginId, IconName>> = {
  light_ai: 'g-chat',
  voice: 'voice',
  screen_awareness: 'look',
  screen_reading: 'search',
  daily_brief: 'history',
  coding_sessions: 'file',
  personal_agent: 'g-task',
  harness_bridge: 'kernel',
  computer_use: 'hand',
  external_access: 'hub',
  motion_generation: 'star',
  motion_capture: 'play',
  dance: 'radio',
  card_game: 'grid',
  screen_live: 'eye',
};

export const iconOf = (id: string): IconName => ICON[id as PluginId] ?? 'tool';

/** The node's one line of what it does; the plug-in's name for one the table does not know. */
export const effectOf = (id: string): string => (id in ICON ? tKey(`settings:featureBoard.effect.${id}`) : '');

export const nameOf = (id: string): string => (id in ICON ? i18next.t(`plugins:${id as PluginId}`) : id);
