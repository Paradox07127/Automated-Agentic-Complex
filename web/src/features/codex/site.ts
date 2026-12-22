import ids from '../../../../protocol/ids.json' with { type: 'json' };
import { language } from '../../i18n';

/** A page of the website: its texts are Chinese at the root and English under `en/`. */
export const docsUrl = (path: string, english = language() !== 'zh-Hans'): string => `${ids.urls.docs_site}/${english ? 'en/' : ''}${path}`;
export const guideUrl = (id: string): string => docsUrl(`guides/${id}/`);
