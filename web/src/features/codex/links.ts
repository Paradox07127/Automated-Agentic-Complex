// Where a link in a docs text leads: a place in the app (`app:…`), or a page of the website.
import ids from '../../../../protocol/ids.json' with { type: 'json' };
import { language } from '../../i18n';
import type { NavTarget } from '../../shell/nav';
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

/** A page of the website: its texts are Chinese at the root and English under `en/`. */
const docsUrl = (path: string): string => `${ids.urls.docs_site}/${language() === 'zh-Hans' ? '' : 'en/'}${path}`;

export const entryUrl = (e: Pick<CodexEntry, 'group' | 'id'>): string => docsUrl(`manual/${e.group}/${e.id}/`);
/** A picture of docs/images on the website. */
export const imageWebUrl = (name: string): string => `${ids.urls.docs_site}/images/${name}`;
export const guideUrl = (id: string): string => docsUrl(`guides/${id}/`);

/** The website's page of a relative link to a file under docs/ (`../../troubleshooting.md#…`); an http(s) address stays; null for any other. */
export function webUrlOf(href: string): string | null {
  if (/^https?:\/\//i.test(href)) return href;
  const m = /^(?:\.\.\/)+([\w/-]+?)(?:\.en)?\.md(#.*)?$/.exec(href);
  return m ? docsUrl(`${m[1]}/${m[2] ?? ''}`) : null;
}
