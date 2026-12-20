// The page's display language and its text (protocol/i18n). It starts in the URL's `lang` (screenshots, tests), else the shell's
// (bridge `language`), else zh-Hans; the shell's later changes arrive as `<html lang>`, which the preload sets.
// Only the display language's tables load: this module waits for them, and a change of language loads the new tables before
// it switches.
import i18next, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { CharacterEntry } from './bridge/character';
import type { Unsubscribe } from './bridge/protocol';
import type { RuntimeSnapshot } from './bridge/runtimeSnapshot';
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

function urlLanguage(): UiLanguage | undefined {
  const param = new URLSearchParams(location.hash.split('?')[1] ?? '').get('lang') ?? new URLSearchParams(location.search).get('lang');
  return isUiLanguage(param) ? param : undefined;
}

function startLanguage(): UiLanguage {
  // Tests of data modules run in Node, without a page.
  if (typeof location === 'undefined') return 'zh-Hans';
  const param = urlLanguage();
  if (param) return param;
  const shell = window.agenticComplex?.language;
  return isUiLanguage(shell) ? shell : 'zh-Hans';
}

/** i18next's event when the current character's pronoun changes; useTranslation re-renders on it as on a language change. */
const PRONOUN_CHANGED = 'pronounChanged';

const start = startLanguage();
// The page's own `<html lang>`, or the shell's if the preload already set it; a change while the first tables load is the shell's.
const bootLang = typeof document === 'undefined' ? '' : document.documentElement.lang;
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
  react: { bindI18n: `languageChanged ${PRONOUN_CHANGED}` },
});

export const language = (): UiLanguage => i18next.language as UiLanguage;
/** The locale for `Intl` and `toLocale*String` in the display language. */
export const intlLocale = (): string => INTL_LOCALE[language()];

/** `i18next.t` for a key built at run time (an id from data), which the types cannot check; tests resolve every such key. */
export const tKey = i18next.t as unknown as (key: string, options?: Record<string, unknown>) => string;

// zh-Hans text says `{{ta}}` of the current character: 她, 他, or 角色 when her package does not say (appCommon `pronoun`). A
// text about another character passes her own `ta`.
let gender: CharacterEntry['gender'];
const applyPronoun = () => {
  i18next.options.interpolation!.defaultVariables = { ta: i18next.t(`appCommon:pronoun.${gender ?? 'unknown'}`) };
};
applyPronoun();
// Registered before any component's, so a page re-rendered for the new language reads its pronoun.
i18next.on('languageChanged', applyPronoun);

/** Sets the current character's gender (CharacterEntry `gender`); the text on screen that says `{{ta}}` re-renders. */
export function setCharacterGender(next: CharacterEntry['gender']): void {
  if (next === gender) return;
  gender = next;
  applyPronoun();
  i18next.emit(PRONOUN_CHANGED);
}

/** The zh-Hans pronoun of a character with this gender, for text about a character other than the current one. */
export const pronounOf = (g: CharacterEntry['gender']): string => i18next.t(`appCommon:pronoun.${g ?? 'unknown'}`);

/** Keeps the pronoun on the current character: the active one of `roster` at once, and again after each switch `onRuntime` reports. */
export function followCharacterGender(roster: () => Promise<Pick<CharacterEntry, 'active' | 'gender'>[]>,
  onRuntime: (cb: (s: RuntimeSnapshot) => void) => Unsubscribe): Unsubscribe {
  let last: string | null = null;
  let reads = 0;
  const read = () => {
    const mine = ++reads;
    void roster().then((list) => {
      if (mine === reads) setCharacterGender(list.find((c) => c.active)?.gender);
    }, () => {});
  };
  read();
  return onRuntime((s) => {
    const { current, switching } = s.character;
    if (current === null) return;
    // A switch's first pushes still carry the character it leaves (data/characterSwitch.ts).
    last ??= current;
    if (switching || current === last) return;
    last = current;
    read();
  });
}

if (typeof document !== 'undefined') {
  const root = document.documentElement;
  const late = root.lang === bootLang || urlLanguage() ? undefined : UI_LANGUAGES.find((l) => l !== start && HTML_LANG[l] === root.lang);
  if (!late) root.lang = HTML_LANG[language()];
  // The language asked for last: a switch commits only once its tables loaded and nothing newer was asked for.
  let wanted = language();
  i18next.on('languageChanged', (lng) => {
    if (!isUiLanguage(lng)) return;
    wanted = lng;
    root.lang = HTML_LANG[lng];
  });
  const follow = () => {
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
  };
  new MutationObserver(follow).observe(root, { attributes: true, attributeFilter: ['lang'] });
  if (late) follow();
}

export default i18next;
