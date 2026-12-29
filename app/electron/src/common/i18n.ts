// The shell's own text (menus, dialogs, notifications, settings rows) from protocol/i18n, in the display language main sets.
import { createInstance } from 'i18next';
import enAppCommon from '../../../../protocol/i18n/en/appCommon.json' with { type: 'json' };
import enAppMain from '../../../../protocol/i18n/en/appMain.json' with { type: 'json' };
import enCommon from '../../../../protocol/i18n/en/common.json' with { type: 'json' };
import enErrors from '../../../../protocol/i18n/en/errors.json' with { type: 'json' };
import enMenus from '../../../../protocol/i18n/en/menus.json' with { type: 'json' };
import enPlugins from '../../../../protocol/i18n/en/plugins.json' with { type: 'json' };
import enSettings from '../../../../protocol/i18n/en/settingsItems.json' with { type: 'json' };
import jaAppCommon from '../../../../protocol/i18n/ja/appCommon.json' with { type: 'json' };
import jaAppMain from '../../../../protocol/i18n/ja/appMain.json' with { type: 'json' };
import jaCommon from '../../../../protocol/i18n/ja/common.json' with { type: 'json' };
import jaErrors from '../../../../protocol/i18n/ja/errors.json' with { type: 'json' };
import jaMenus from '../../../../protocol/i18n/ja/menus.json' with { type: 'json' };
import jaPlugins from '../../../../protocol/i18n/ja/plugins.json' with { type: 'json' };
import jaSettings from '../../../../protocol/i18n/ja/settingsItems.json' with { type: 'json' };
import zhAppCommon from '../../../../protocol/i18n/zh-Hans/appCommon.json' with { type: 'json' };
import zhAppMain from '../../../../protocol/i18n/zh-Hans/appMain.json' with { type: 'json' };
import zhCommon from '../../../../protocol/i18n/zh-Hans/common.json' with { type: 'json' };
import zhErrors from '../../../../protocol/i18n/zh-Hans/errors.json' with { type: 'json' };
import zhMenus from '../../../../protocol/i18n/zh-Hans/menus.json' with { type: 'json' };
import zhPlugins from '../../../../protocol/i18n/zh-Hans/plugins.json' with { type: 'json' };
import zhSettings from '../../../../protocol/i18n/zh-Hans/settingsItems.json' with { type: 'json' };
import type { CharacterGender } from './character.ts';
import { forWindows, NAME_SPACING, UI_LANGUAGES } from '../../../../protocol/i18n/language.mts';

export const i18n = createInstance();
void i18n.use(NAME_SPACING).init({
  resources: {
    'zh-Hans': { appCommon: zhAppCommon, appMain: zhAppMain, common: zhCommon, errors: zhErrors, menus: zhMenus, plugins: zhPlugins, settingsItems: zhSettings },
    en: { appCommon: enAppCommon, appMain: enAppMain, common: enCommon, errors: enErrors, menus: enMenus, plugins: enPlugins, settingsItems: enSettings },
    ja: { appCommon: jaAppCommon, appMain: jaAppMain, common: jaCommon, errors: jaErrors, menus: jaMenus, plugins: jaPlugins, settingsItems: jaSettings },
  },
  lng: 'zh-Hans',
  fallbackLng: false,
  supportedLngs: [...UI_LANGUAGES],
  ns: ['appCommon', 'appMain', 'common', 'errors', 'menus', 'plugins', 'settingsItems'],
  defaultNS: 'menus',
  initAsync: false,
  interpolation: { escapeValue: false },
  postProcess: NAME_SPACING.name,
});

/** Puts the Windows wording in every table; platform/index.ts calls it there. */
export function wordForWindows(): void {
  for (const language of UI_LANGUAGES) for (const ns of i18n.options.ns as string[]) i18n.addResourceBundle(language, ns, forWindows(i18n.getResourceBundle(language, ns)), false, true);
}

/** The first key of the shell's own fixed sentence that `text` is, as `appMain:shared.timeout`; undefined for any other text, also a
 *  sentence with something filled in. */
export function sentenceKey(text: string): string | undefined {
  const keys = (table: object, at: string): string[] => Object.entries(table).flatMap(([name, v]) => (typeof v === 'string' ? [at + name] : keys(v as object, `${at}${name}.`)));
  return text === '' ? undefined : ['appMain', 'appCommon'].flatMap((ns) => keys(i18n.getResourceBundle(i18n.language, ns) as object, `${ns}:`)).find((key) => tKey(key) === text);
}

/** `i18n.t` for a key built at run time (a config key, an option value), which the types cannot check; tests resolve every
 *  such key in each language. */
export const tKey = i18n.t as unknown as (key: string, options?: Record<string, unknown>) => string;

// zh-Hans text says `{{ta}}` of the current character: 她, 他, or 角色 when her package does not say (appCommon `pronoun`). The
// shell reads its text as it shows it, so nothing on screen needs redrawing.
let gender: CharacterGender | undefined;
const applyPronoun = () => {
  i18n.options.interpolation!.defaultVariables = { ta: i18n.t(`appCommon:pronoun.${gender ?? 'unknown'}`) };
};
applyPronoun();
i18n.on('languageChanged', applyPronoun);

/** Sets the current character's gender (character.list `gender`). */
export function setCharacterGender(next: CharacterGender | undefined): void {
  gender = next;
  applyPronoun();
}
