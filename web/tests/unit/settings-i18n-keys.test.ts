// Keys the settings page builds from ids at run time (tKey): every one resolves in each display language.
import { afterAll, describe, expect, it } from 'vitest';
import i18next, { UI_LANGUAGES } from '../../src/i18n';
import { DEMO_SCHEMA } from '../../src/mock/settings';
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

  it('labels and option labels of the demo schema', async () => {
    await i18next.changeLanguage(lng);
    for (const r of DEMO_SCHEMA) {
      expect(unresolved(r.label), `${r.id}: ${r.label}`).toBe(false);
      for (const o of r.options ?? []) expect(unresolved(o.label), `${r.id}.${o.value}: ${o.label}`).toBe(false);
    }
  });
});
