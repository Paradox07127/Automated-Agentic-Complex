// The page's display language and its text (protocol/i18n). It starts in the URL's `lang` (screenshots, tests), else the shell's
// (bridge `language`), else zh-Hans; the shell's later changes arrive as `<html lang>`, which the preload sets.
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';

export const UI_LANGUAGES = ['zh-Hans', 'en', 'ja'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** app/electron/src/common/language.ts HTML_LANG. */
export const HTML_LANG: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en', ja: 'ja' };
const INTL_LOCALE: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en-US', ja: 'ja-JP' };

const tables = import.meta.glob<Record<string, unknown>>('../../protocol/i18n/*/*.json', { eager: true, import: 'default' });
const resources: Record<string, Record<string, Record<string, unknown>>> = {};
for (const [path, table] of Object.entries(tables)) {
  const [, lng, ns] = /\/i18n\/([^/]+)\/([^/]+)\.json$/.exec(path)!;
  (resources[lng!] ??= {})[ns!] = table;
}

export const isUiLanguage = (v: unknown): v is UiLanguage => UI_LANGUAGES.includes(v as UiLanguage);

/** app/electron/src/common/language.ts systemLanguage. */
export function systemLanguage(preferred: readonly string[]): UiLanguage {
  for (const id of preferred) {
    const lng = id.split(/[-_]/)[0]!.toLowerCase();
    if (lng === 'zh') return 'zh-Hans';
    if (lng === 'en' || lng === 'ja') return lng;
  }
  return 'en';
}

function startLanguage(): UiLanguage {
  // Tests of data modules run in Node, without a page.
  if (typeof location === 'undefined') return 'zh-Hans';
  const param = new URLSearchParams(location.hash.split('?')[1] ?? '').get('lang') ?? new URLSearchParams(location.search).get('lang');
  if (isUiLanguage(param)) return param;
  const shell = window.agenticComplex?.language;
  return isUiLanguage(shell) ? shell : 'zh-Hans';
}

void i18next.use(initReactI18next).init({
  resources,
  lng: startLanguage(),
  fallbackLng: false,
  supportedLngs: [...UI_LANGUAGES],
  ns: Object.keys(resources['zh-Hans']!),
  defaultNS: 'common',
  initAsync: false,
  interpolation: { escapeValue: false },
});

export const language = (): UiLanguage => i18next.language as UiLanguage;
/** The locale for `Intl` and `toLocale*String` in the display language. */
export const intlLocale = (): string => INTL_LOCALE[language()];

/** `i18next.t` for a key built at run time (an id from data), which the types cannot check; tests resolve every such key. */
export const tKey = i18next.t as unknown as (key: string, options?: Record<string, unknown>) => string;

if (typeof document !== 'undefined') {
  const root = document.documentElement;
  root.lang = HTML_LANG[language()];
  i18next.on('languageChanged', (lng) => {
    if (isUiLanguage(lng)) root.lang = HTML_LANG[lng];
  });
  new MutationObserver(() => {
    const lng = UI_LANGUAGES.find((l) => HTML_LANG[l] === root.lang);
    if (lng && lng !== language()) void i18next.changeLanguage(lng);
  }).observe(root, { attributes: true, attributeFilter: ['lang'] });
}

export default i18next;
