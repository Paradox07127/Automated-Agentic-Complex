import type { PluginId } from '../plugins/plugins.generated.mts';

/** What the menus, the keys and the window's frame need of a main-window page; `Icon`, `Glyph` and `Clip` are the web's names. */
export interface Page<Icon = string, Glyph = string, Clip = string> {
  /** Its name's key under `common:nav`. */
  name: string;
  /** Drawn before the name in the page menu, ⌘K and 主页's keys. */
  icon: Icon;
  /** English name; ⌘K search matches it, nothing on screen shows it. */
  en: string;
  /** Position in the page menu, ascending. */
  order: number;
  hotkey?: `⌘${string}`;
  /** false: reachable by URL only, kept out of the page menu and ⌘K (the native onboarding window). */
  nav?: false;
  /** Offered in the page menu and ⌘K only in 开发者模式; without it the page decides what its URL shows (诊断 goes to 主页). */
  devOnly?: true;
  /** Its plug-ins: while none of them runs the menus and ⌘K mark it 已关闭, and the page opens greyed under its switch. */
  pluginsAny?: readonly PluginId[];
  /** How its top is drawn: its mark (// 任务) unless set; `path` a path bar (icon › 记忆 › level), `stage` her name over her stage. */
  look?: 'path' | 'stage';
  /** The game's icon left of the title. */
  glyph?: Glyph;
  /** Its own ground starts at the window's top edge, under the top: the top has no band of its own. */
  underTop?: true;
  /** false: no lattice in the window's corner; its half-clear boxes reach there and would show it through. */
  lattice?: false;
  /** The clip its leaving copy plays; without one it fades. */
  exit?: Clip;
}

/** Every main-window page by its route id, those with a key in the keys' order. */
export const PAGES = {
  home: { name: 'home', icon: 'grid', en: 'Home', order: 5, hotkey: '⌘0', exit: 'watchOut' },
  overview: { name: 'dailyReport', icon: 'sun', en: 'Briefing', order: 10, hotkey: '⌘1', pluginsAny: ['daily_brief'],
    look: 'path', glyph: 'adventurebook_icon', underTop: true, exit: 'missionOut' },
  chat: { name: 'chat', icon: 'send', en: 'Chat', order: 20, hotkey: '⌘2', pluginsAny: ['light_ai', 'harness_bridge'], lattice: false, exit: 'snsFriendOut' },
  memory: { name: 'memory', icon: 'data', en: 'Memory', order: 30, hotkey: '⌘3', pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'],
    look: 'path', glyph: 'narrate', underTop: true, exit: 'prtsOut' },
  character: { name: 'operator', icon: 'user', en: 'Character', order: 15, hotkey: '⌘4', look: 'stage', glyph: 'charinfo_icon', underTop: true, exit: 'charInfoOut' },
  tasks: { name: 'tasks', icon: 'clock', en: 'Tasks', order: 40, hotkey: '⌘5', pluginsAny: ['personal_agent', 'coding_sessions'], underTop: true },
  features: { name: 'features', icon: 'hand', en: 'Features', order: 75, hotkey: '⌘6', underTop: true },
  settings: { name: 'settings', icon: 'settings', en: 'Settings', order: 80, hotkey: '⌘,', underTop: true, lattice: false, exit: 'settingOut' },
  inbox: { name: 'inbox', icon: 'mail', en: 'Mailbox', order: 78, look: 'path', glyph: 'ui_main_menu_mail_btn', underTop: true, exit: 'mailOut' },
  diag: { name: 'diagnostics', icon: 'd-overview', en: 'Diagnostics', order: 110, devOnly: true, lattice: false },
  onboarding: { name: 'firstTimeSetup', icon: 'star', en: 'Onboarding', order: 90, nav: false, lattice: false },
} as const satisfies Record<string, Page>;

export type RouteId = keyof typeof PAGES;
type KeyedId = { [K in RouteId]: (typeof PAGES)[K] extends { hotkey: string } ? K : never }[RouteId];

/** The pages with a key of their own, in the keys' order. */
export const KEYED_PAGES = (Object.keys(PAGES) as RouteId[]).filter((id): id is KeyedId => 'hotkey' in PAGES[id]);

/** The main window's other fixed keys, by their row on 快捷键; `label` is its name's key. */
export const WINDOW_KEYS = {
  hk_cmdk: { key: '⌘K', label: 'common:nav.quickSearch' },
  hk_new: { key: '⌘N', label: 'common:actions.assignTask' },
  hk_find: { key: '⌘F', label: 'common:actions.findSettings' },
} as const;
