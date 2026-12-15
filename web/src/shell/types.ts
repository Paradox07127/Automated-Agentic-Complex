import type { RouteComponent } from '@tanstack/react-router';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';
import type { IconName } from '../ui/Icon';

/** A screenshot-able state of a page: name plus the hash query that opens it. */
export interface Demo {
  name: string;
  params: Record<string, string>;
}

/** A room station's `when` word: the moments of her day a station suits. */
export type SceneMoment = 'default' | 'greet' | 'talk' | 'rest' | 'play';

/** What every `src/pages/<id>/route.ts` exports as `route`. */
export interface PageRoute {
  /** Equals the directory name. */
  id: string;
  /** `/<id>`. */
  path: `/${string}`;
  title: string;
  /** Drawn before the title in the page menu, ⌘K and 主页's keys. */
  icon?: IconName;
  /** English name; ⌘K search matches it, nothing on screen shows it. */
  en: string;
  /** Sidebar position, ascending. */
  order: number;
  group: 'primary' | 'secondary';
  hotkey?: string;
  /** false: reachable by URL only, kept out of the sidebar and ⌘K (the native onboarding window). */
  nav?: false;
  /** Offered in the sidebar, ⌘K and the hotkeys only in 开发者模式; without it the page decides what its URL shows (诊断 goes to 主页). */
  devOnly?: true;
  /** The plug-in it belongs to: while that plug-in is off the menus and ⌘K mark it 已关闭, and the page opens greyed under its switch. */
  plugin?: PluginId;
  /** Alternative plug-in gating: when set, menus and ⌘K mark the page 已关闭 unless at least one listed plug-in runs. */
  pluginsAny?: readonly PluginId[];
  /** 'crumbs': the top bar is a breadcrumb strip (主页 › page › its selected tab) with a back key at its right end, and the
   *  page's own tabs are not in it: the page draws them under an element with `data-page-tabs` (the shell's, at the top of
   *  the content, holds PageHeaderSlot's `tabs`), where Q / E step through them. */
  bar?: 'crumbs';
  /** The moment of the selected room scene the page stands in (a station's `when`); while there is a room scene the shell
   *  draws it under the page (SceneBackdrop). Absent: no scene behind the page. */
  scene?: SceneMoment;
  /** The page draws the room in its own stage (`useScene().station` to useLivePreview's `room`); the shell lays nothing under it. */
  sceneStage?: true;
  /** The page's width in px below which it and her no longer fit side by side: narrower, the shell lays no scene under it. */
  sceneMinWidth?: number;
  /** Lazy for the pages (`lazyRouteComponent`), so each page's code loads on first visit. */
  component: RouteComponent;
}
