// The display language: config.json `ui_language` ('system' or one of UI_LANGUAGES) and what it resolves to.

export const UI_LANGUAGES = ['zh-Hans', 'en', 'ja'] as const;
export type UiLanguage = typeof UI_LANGUAGES[number];

export const isUiLanguage = (v: unknown): v is UiLanguage => UI_LANGUAGES.includes(v as UiLanguage);

/** The first of the system's `preferred` languages the app has (any Chinese is zh-Hans); English when none is. */
export function systemLanguage(preferred: readonly string[]): UiLanguage {
  for (const id of preferred) {
    const language = id.split(/[-_]/)[0]!.toLowerCase();
    if (language === 'zh') return 'zh-Hans';
    if (language === 'en' || language === 'ja') return language;
  }
  return 'en';
}

/** `setting` when it names a language, else the system's. */
export const uiLanguage = (setting: unknown, preferred: readonly string[]): UiLanguage =>
  (isUiLanguage(setting) ? setting : systemLanguage(preferred));

/** `<html lang>` of each language: the shell's preload sets it, the pages read it back. */
export const HTML_LANG: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en', ja: 'ja' };
