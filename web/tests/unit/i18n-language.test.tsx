// The display language: the shell's `<html lang>` switches the page, which mounts again and reads its text in the new language.
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import i18n, { intlLocale, language } from '../../src/i18n';
import { LanguageRoot } from '../../src/shell/LanguageRoot';

/** Reads its text outside any hook, as module tables do. */
function Plain() {
  return <span>{i18n.t('common:actions.cancel')}</span>;
}

afterEach(async () => {
  await act(() => i18n.changeLanguage('zh-Hans'));
});

describe('display language', () => {
  it('starts in zh-Hans with every namespace in all three languages', () => {
    expect(language()).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-CN');
    for (const lng of ['zh-Hans', 'en', 'ja']) {
      for (const ns of ['common', 'menus', 'plugins', 'settings', 'settingsItems']) expect(i18n.hasResourceBundle(lng, ns), `${lng}/${ns}`).toBe(true);
    }
  });

  it('follows <html lang> as the preload sets it, without a reload', async () => {
    render(<LanguageRoot><Plain /></LanguageRoot>);
    expect(screen.getByText('取消')).toBeTruthy();
    await act(async () => {
      document.documentElement.lang = 'en';
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText('Cancel')).toBeTruthy();
    expect(intlLocale()).toBe('en-US');
    await act(async () => {
      document.documentElement.lang = 'ja';
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText('キャンセル')).toBeTruthy();
  });
});
