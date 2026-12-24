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

/** A text table; the nested ones too. */
interface Table { readonly [key: string]: string | Table }

/** `table` as Windows reads it: `<key>` is a text's macOS wording, `<key>Windows` beside it what stands in its place there. */
export const forWindows = (table: Table): Table =>
  Object.fromEntries(Object.entries(table).map(([key, text]) => [key, typeof text === 'string' ? table[`${key}Windows`] ?? text : forWindows(text)]));
/** The i18next post-processor of the pages and the shell: zh-Hans text sets a space between a Chinese character and a value put in beside it
 *  that begins or ends in Latin letters or digits (「保存并打开 AI 对话」). Values without a letter, as in 3月, keep to the text. */
export const NAME_SPACING = {
  type: 'postProcessor' as const,
  name: 'nameSpacing',
  process(text: string, _key: string | string[], values: object, i18n: { language: string }): string {
    if (i18n.language !== 'zh-Hans' || typeof text !== 'string') return text;
    for (const v of Object.values(values) as unknown[]) {
      if (typeof v !== 'string' || !/[a-z]/i.test(v)) continue;
      text = text.split(v).reduce((before, after) =>
        `${before}${/\p{Script=Han}$/u.test(before) && /^[a-z\d]/i.test(v) ? ' ' : ''}${v}${/[a-z\d]$/i.test(v) && /^\p{Script=Han}/u.test(after) ? ' ' : ''}${after}`);
    }
    return text;
  },
};

/** `<html lang>` of each language: the shell's preload sets it, the pages read it back. */
export const HTML_LANG: Readonly<Record<UiLanguage, string>> = { 'zh-Hans': 'zh-CN', en: 'en', ja: 'ja' };
