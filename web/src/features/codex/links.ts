// Where a link in a docs text leads: a place in the app (`app:…`), or a page of the website.
import ids from '../../../../protocol/ids.json' with { type: 'json' };
import { hasDesktopShortcut } from '../../bridge/platformText';
import { language } from '../../i18n';
import { cardOf, groupOf, isGroup } from '../../pages/settings/registry';
import type { NavTarget } from '../../shell/nav';
import { pageRoutes } from '../../shell/registry';
import type { CodexEntry } from './types';

/** What the parts of an `app:<page>/…` link after the page name. */
const PLACE: Readonly<Record<string, readonly string[]>> = {
  settings: ['group', 'item'],
  features: ['item'],
  character: ['pane'],
  memory: ['view'],
  tasks: ['tab'],
};

/** `app:settings/<group>/<row>`, `app:features/<row>`, `app:character/<pane>`, `app:memory/<view>`, `app:tasks/<tab>` or `app:<page>`. */
export function appTarget(href: string): NavTarget {
  const [page = '', ...at] = href.slice('app:'.length).split('/');
  return { page, ...Object.fromEntries(at.map((v, i) => [PLACE[page]?.[i], v])) } as NavTarget;
}

/** The places inside a page an `app:` link can name; for 设置 and 功能 the settings registry has them. */
const PANES: ReadonlyArray<NavTarget & { page: 'character' }> = (['motion', 'look', 'voice', 'manage', 'mmd', 'persona'] as const).map((pane) => ({ page: 'character', pane }));
const VIEWS: ReadonlyArray<NavTarget & { page: 'memory' }> = (['about', 'projects', 'activity'] as const).map((view) => ({ page: 'memory', view }));
const TASK_TABS: ReadonlyArray<NavTarget & { page: 'tasks' }> = (['run', 'sched', 'done'] as const).map((tab) => ({ page: 'tasks', tab }));
const PLACES = new Set([...PANES, ...VIEWS, ...TASK_TABS].map((x) => JSON.stringify(x)));

/** Whether this build has the place; a notice from the website can name one that only another version has. */
export function leads(target: NavTarget): boolean {
  if (!pageRoutes.some((r) => r.id === target.page)) return false;
  if (target.page === 'settings') {
    if (target.item === 'desktopShortcut' && !(window.agenticComplex?.capabilities.desktopShortcut ?? hasDesktopShortcut())) return false;
    return (target.group == null || isGroup(target.group)) && (target.item == null || groupOf(target.item) === target.group);
  }
  if (target.page === 'features') return target.item == null || cardOf(target.item) != null;
  return Object.keys(target).length === 1 || PLACES.has(JSON.stringify(target));
}

/** A page of the website: its texts are Chinese at the root and English under `en/`. */
const docsUrl = (path: string, english = language() !== 'zh-Hans'): string => `${ids.urls.docs_site}/${english ? 'en/' : ''}${path}`;

export const entryUrl = (e: Pick<CodexEntry, 'group' | 'id'>): string => docsUrl(`manual/${e.group}/${e.id}/`);
/** A picture of docs/images on the website. */
export const imageWebUrl = (name: string): string => `${ids.urls.docs_site}/images/${name}`;
export const guideUrl = (id: string): string => docsUrl(`guides/${id}/`);

/** The website's page of a relative link to a file under docs/ (`../../troubleshooting.md#…`); an http(s) address stays; null for any other. */
export function webUrlOf(href: string): string | null {
  if (/^https?:\/\//i.test(href)) return href;
  const m = /^(?:\.\.\/)+([\w/-]+?)(\.en)?\.md(#.*)?$/.exec(href);
  if (!m) return null;
  const [, page, en, heading] = m;
  // Heading ids differ per language, so a link to one keeps its file's.
  return heading ? docsUrl(`${page}/${heading}`, en != null) : docsUrl(`${page}/`);
}
