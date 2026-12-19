// The page's display language and its text (protocol/i18n). It starts in the URL's `lang` (screenshots, tests), else the shell's
// (bridge `language`), else zh-Hans; the shell's later changes arrive as `<html lang>`, which the preload sets.
// Only the display language's tables load: this module waits for them, and a change of language loads the new tables before
// it switches.
import i18next, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
// domain/errorText reads zh-Hans `common:nav.logs` in every display language.
import zhCommon from '../../protocol/i18n/zh-Hans/common.json';

export const UI_LANGUAGES = ['zh-Hans', 'en', 'ja'] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];

/** app/electron/src/common/language.ts HTML_LANG. */
export const HTML_LANG: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en', ja: 'ja' };
const INTL_LOCALE: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en-US', ja: 'ja-JP' };

const LOCALES = import.meta.glob<Record<string, ResourceKey>>('./locales/*.ts', { import: 'default' });
const loads = new Map<string, Promise<Record<string, ResourceKey>>>();

/** One language's tables by namespace. */
function tables(lng: string): Promise<Record<string, ResourceKey>> {
  let load = loads.get(lng);
  if (!load) {
    load = LOCALES[`./locales/${lng}.ts`]!().then((files) => Object.fromEntries(Object.entries(files).map(([path, table]) => [/([^/]+)\.json$/.exec(path)![1]!, table])));
    loads.set(lng, load);
    load.catch(() => loads.delete(lng));
  }
  return load;
}

const backend: BackendModule = {
  type: 'backend',
  init() {},
  read(lng, ns, done) {
    tables(lng).then(
      (t) => done(null, t[ns]),
      (e: Error) => done(e, false),
    );
  },
};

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

const start = startLanguage();
const first = await tables(start);
await i18next.use(backend).use(initReactI18next).init({
  resources: { 'zh-Hans': { common: zhCommon }, [start]: first },
  partialBundledLanguages: true,
  lng: start,
  fallbackLng: false,
  supportedLngs: [...UI_LANGUAGES],
  ns: Object.keys(first),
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
  // The language asked for last: a switch commits only once its tables loaded and nothing newer was asked for.
  let wanted = language();
  i18next.on('languageChanged', (lng) => {
    if (!isUiLanguage(lng)) return;
    wanted = lng;
    root.lang = HTML_LANG[lng];
  });
  new MutationObserver(() => {
    const lng = UI_LANGUAGES.find((l) => HTML_LANG[l] === root.lang);
    if (!lng || lng === wanted) return;
    wanted = lng;
    void tables(lng).then(
      () => {
        if (wanted === lng) void i18next.changeLanguage(lng);
      },
      () => {
        if (wanted === lng) wanted = language();
      },
    );
  }).observe(root, { attributes: true, attributeFilter: ['lang'] });
}

export default i18next;
