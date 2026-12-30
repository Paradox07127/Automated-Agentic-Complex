import type { PluginId } from '../plugins/plugins.generated.mts';

/** What the menus, the keys and the window's frame need of a main-window page; `Icon` and `Clip` are the web's names. */
export interface Page<Icon = string, Clip = string> {
  /** Its name's key under `common:nav`. */
  name: string;
  /** Drawn before the name in the page menu, ⌘K and 主页's keys. */
  icon: Icon;
  /** English name; ⌘K search matches it, nothing on screen shows it. */
  en: string;
  /** Position in the page menu, ascending. */
  order: number;
  /** false: reachable by URL only, kept out of the page menu and ⌘K (the native onboarding window). */
  nav?: false;
  /** Offered in the page menu and ⌘K only in 开发者模式; without it the page decides what its URL shows (诊断 goes to 主页). */
  devOnly?: true;
  /** Its plug-ins: while none of them runs the menus and ⌘K mark it 已关闭, and the page opens greyed under its switch. */
  pluginsAny?: readonly PluginId[];
  /** How its top is drawn: its mark (// 任务) unless set; `path` a path bar (icon › 记忆 › level), `stage` her name over her stage. */
  look?: 'path' | 'stage';
  /** Its own ground starts at the window's top edge, under the top: the top has no band of its own. */
  underTop?: true;
  /** false: no lattice in the window's corner; its half-clear boxes reach there and would show it through. */
  lattice?: false;
  /** The clip its leaving copy plays; without one it fades. */
  exit?: Clip;
}

/** Every main-window page by its route id. */
export const PAGES = {
  home: { name: 'home', icon: 'home', en: 'Home', order: 5, exit: 'watchOut' },
  overview: { name: 'dailyReport', icon: 'report', en: 'Briefing', order: 10,
    look: 'path', underTop: true },
  chat: { name: 'chat', icon: 'g-chat', en: 'Chat', order: 20, pluginsAny: ['light_ai'], lattice: false, exit: 'snsFriendOut' },
  memory: { name: 'memory', icon: 'g-memory', en: 'Memory', order: 30, pluginsAny: ['light_ai', 'daily_brief', 'screen_awareness'],
    look: 'path', underTop: true },
  character: { name: 'operator', icon: 'character', en: 'Character', order: 15, look: 'stage', underTop: true, exit: 'charInfoOut' },
  tasks: { name: 'tasks', icon: 'g-task', en: 'Tasks', order: 40, pluginsAny: ['light_ai', 'coding_sessions'], underTop: true },
  features: { name: 'features', icon: 'component', en: 'Features', order: 75, underTop: true },
  settings: { name: 'settings', icon: 'settings', en: 'Settings', order: 80, underTop: true, lattice: false, exit: 'settingOut' },
  inbox: { name: 'inbox', icon: 'mail', en: 'Mailbox', order: 78, look: 'path', underTop: true, exit: 'mailOut' },
  diag: { name: 'diagnostics', icon: 'd-overview', en: 'Diagnostics', order: 110, devOnly: true, lattice: false },
  onboarding: { name: 'firstTimeSetup', icon: 'star', en: 'Onboarding', order: 90, nav: false, lattice: false },
} as const satisfies Record<string, Page>;

export type RouteId = keyof typeof PAGES;

/** The pages with a key of their own, `hk_page_<id>` in the settings table, in the keys' order. */
export const KEYED_PAGES = ['home', 'overview', 'chat', 'memory', 'character', 'tasks', 'features', 'settings'] as const satisfies readonly RouteId[];
