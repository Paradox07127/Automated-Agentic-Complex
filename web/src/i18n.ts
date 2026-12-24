// The page's display language and its text (protocol/i18n). It starts in the URL's `lang` (screenshots, tests), else the shell's,
// else zh-Hans, and follows the shell's later changes (bridge `onLanguage`).
// Only the display language's tables load: this module waits for them, and a change of language loads the new tables before
// it switches.
import i18next, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { CharacterEntry } from './bridge/character';
import { pageQuery } from './ui/pageQuery';
// domain/errorText reads zh-Hans `common:nav.logs` in every display language.
import zhCommon from '../../protocol/i18n/zh-Hans/common.json';
import { forWindows, HTML_LANG, isUiLanguage, NAME_SPACING, UI_LANGUAGES, type UiLanguage } from '../../protocol/i18n/language.mts';

const INTL_LOCALE: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en-US', ja: 'ja-JP' };

const LOCALES = import.meta.glob<Record<string, ResourceKey>>('./locales/*.ts', { import: 'default' });
const loads = new Map<string, Promise<Record<string, ResourceKey>>>();

/** Read once: the page's shell never changes. */
const WINDOWS = typeof window !== 'undefined' && window.agenticComplex?.platform === 'windows';

/** One language's tables by namespace, in the words of the shell's system. */
function tables(lng: string): Promise<Record<string, ResourceKey>> {
  let load = loads.get(lng);
  if (!load) {
    load = LOCALES[`./locales/${lng}.ts`]!().then((files) => Object.fromEntries(Object.entries(files).map(([path, table]) => [/([^/]+)\.json$/.exec(path)![1]!, WINDOWS ? forWindows(table as Parameters<typeof forWindows>[0]) : table])));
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

function urlLanguage(): UiLanguage | undefined {
  const param = pageQuery().get('lang');
  return isUiLanguage(param) ? param : undefined;
}

/** The language asked for last: a switch commits only once its tables loaded and nothing newer was asked for. */
let wanted: UiLanguage = 'zh-Hans';
/** Switches to `wanted`; nothing until the first tables are in. */
let follow = () => {};
// Tests of data modules run in Node, without a page.
if (typeof window !== 'undefined') {
  window.agenticComplex?.onLanguage((lng) => {
    if (lng === wanted) return;
    wanted = lng;
    follow();
  });
  wanted = urlLanguage() ?? wanted;
}
const start = wanted;

/** i18next's event when the current character's pronoun changes; useTranslation re-renders on it as on a language change. */
const PRONOUN_CHANGED = 'pronounChanged';

const first = await tables(start);
await i18next.use(backend).use(initReactI18next).use(NAME_SPACING).init({
  resources: { 'zh-Hans': { common: zhCommon }, [start]: first },
  partialBundledLanguages: true,
  lng: start,
  fallbackLng: false,
  supportedLngs: [...UI_LANGUAGES],
  ns: Object.keys(first),
  defaultNS: 'common',
  initAsync: false,
  interpolation: { escapeValue: false },
  postProcess: NAME_SPACING.name,
  react: { bindI18n: `languageChanged ${PRONOUN_CHANGED}` },
});

export const language = (): UiLanguage => i18next.language as UiLanguage;
/** The locale for `Intl` and `toLocale*String` in the display language. */
export const intlLocale = (): string => INTL_LOCALE[language()];

/** `i18next.t` for a key built at run time (an id from data), which the types cannot check; tests resolve every such key. */
export const tKey = i18next.t as unknown as (key: string, options?: Record<string, unknown>) => string;

// zh-Hans text says `{{ta}}` of the current character: 她, 他, or 角色 when her package does not say (appCommon `pronoun`). A
// text about another character passes her own `ta`.
let gender: CharacterEntry['gender'] | null;
const applyPronoun = () => {
  i18next.options.interpolation!.defaultVariables = { ta: i18next.t(`appCommon:pronoun.${gender ?? 'unknown'}`) };
};
applyPronoun();
// Registered before any component's, so a page re-rendered for the new language reads its pronoun.
i18next.on('languageChanged', applyPronoun);

/** Sets the current character's gender (CharacterEntry `gender`); the text on screen that says `{{ta}}` re-renders. */
export function setCharacterGender(next: CharacterEntry['gender'] | null): void {
  if (next === gender) return;
  gender = next;
  applyPronoun();
  i18next.emit(PRONOUN_CHANGED);
}

/** The zh-Hans pronoun of a character with this gender, for text about a character other than the current one. */
export const pronounOf = (g: CharacterEntry['gender']): string => i18next.t(`appCommon:pronoun.${g ?? 'unknown'}`);

if (typeof document !== 'undefined') {
  const apply = () => { document.documentElement.lang = HTML_LANG[language()]; };
  apply();
  i18next.on('languageChanged', apply);
}

follow = () => {
  const lng = wanted;
  void tables(lng).then(
    () => {
      if (wanted === lng) void i18next.changeLanguage(lng);
    },
    () => {
      if (wanted === lng) wanted = language();
    },
  );
};
if (wanted !== start) follow();

export default i18next;
