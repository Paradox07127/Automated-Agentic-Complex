// Keys the settings page builds from ids at run time (tKey): every one resolves in each display language.
import { afterAll, describe, expect, it } from 'vitest';
import i18next from '../../src/i18n';
import { UI_LANGUAGES } from '../../../protocol/i18n/language.mts';
import { labelOf, REGISTRY } from '../../src/pages/settings/registry';

/** A text i18next could not find comes back as its key. */
const unresolved = (text: string) => text === '' || /^(settings|settingsItems|plugins|common):|^[\w-]+(\.[\w-]+)+$/.test(text);

afterAll(() => i18next.changeLanguage('zh-Hans'));

describe.each(UI_LANGUAGES)('settings text in %s', (lng) => {
  it('names, sections and search words of every registry row', async () => {
    await i18next.changeLanguage(lng);
    for (const r of REGISTRY) {
      for (const text of [r.label, r.section, r.keywords, labelOf(r.id)]) expect(unresolved(text), `${r.id}: ${text}`).toBe(false);
    }
    for (const id of ['acpLauncher', 'piProvider']) expect(unresolved(labelOf(id)), id).toBe(false);
  });

  it('names each plug-in switch row as its feature card does', async () => {
    await i18next.changeLanguage(lng);
    for (const r of REGISTRY.filter((r) => r.id.startsWith('plugins.'))) expect(labelOf(r.id), r.id).toBe(i18next.t(`plugins:${r.id.slice('plugins.'.length)}` as 'plugins:voice'));
  });
});
