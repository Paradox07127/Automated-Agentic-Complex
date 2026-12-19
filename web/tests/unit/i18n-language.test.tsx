// The display language: the shell's `<html lang>` switches the page, which mounts again and reads its text in the new language.
// Only the display language's tables load at start; another loads before the page switches to it.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n, { intlLocale, language } from '../../src/i18n';
import { LanguageRoot } from '../../src/shell/LanguageRoot';

/** The next import of the en tables fails, as a chunk renamed by a redeploy does. */
const enChunk = vi.hoisted(() => ({ fail: false }));
vi.mock('../../src/locales/en.ts', async (importOriginal) => {
  if (enChunk.fail) {
    enChunk.fail = false;
    throw new Error('chunk not found');
  }
  return importOriginal();
});

/** Lets every pending promise callback and i18next commit run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Every text Plain has rendered. */
const shown: string[] = [];

/** Reads its text outside any hook, as module tables do. */
function Plain() {
  const text = i18n.t('common:actions.cancel');
  shown.push(text);
  return <span>{text}</span>;
}

afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-Hans'));
  shown.length = 0;
});

describe('display language', () => {
  it('starts in zh-Hans with its namespaces only, the other languages not loaded', () => {
    expect(language()).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-CN');
    for (const ns of ['common', 'menus', 'plugins', 'settings', 'settingsItems']) expect(i18n.hasResourceBundle('zh-Hans', ns), ns).toBe(true);
    for (const lng of ['en', 'ja']) expect(i18n.hasResourceBundle(lng, 'common'), lng).toBe(false);
  });

  it('keeps the shown language when the new one fails to load, and loads it when asked again', async () => {
    render(<LanguageRoot><Plain /></LanguageRoot>);
    const root = document.documentElement;
    enChunk.fail = true;
    act(() => void (root.lang = 'en'));
    await act(settle);
    expect(language()).toBe('zh-Hans');
    expect(screen.getByText('取消')).toBeTruthy();
    act(() => void (root.lang = 'en'));
    await waitFor(() => expect(screen.getByText('Cancel')).toBeTruthy());
    expect(language()).toBe('en');
  });

  it('ends on the language asked for last when <html lang> changes again before the first one has loaded', async () => {
    const root = document.documentElement;
    root.lang = 'ja';
    await Promise.resolve();
    expect(i18n.hasResourceBundle('ja', 'common')).toBe(false);
    root.lang = 'zh-CN';
    await import('../../src/locales/ja.ts');
    await settle();
    expect(language()).toBe('zh-Hans');
    expect(root.lang).toBe('zh-CN');
  });

  it('keeps the old language until the new one has loaded', async () => {
    const switching = i18n.changeLanguage('ja');
    expect(language()).toBe('zh-Hans');
    expect(i18n.t('common:actions.cancel')).toBe('取消');
    await switching;
    expect(language()).toBe('ja');
    expect(i18n.t('common:actions.cancel')).toBe('キャンセル');
  });

  it('follows <html lang> as the preload sets it, without a reload, and loads each language before it shows it', async () => {
    render(<LanguageRoot><Plain /></LanguageRoot>);
    expect(screen.getByText('取消')).toBeTruthy();
    act(() => void (document.documentElement.lang = 'en'));
    await waitFor(() => expect(screen.getByText('Cancel')).toBeTruthy());
    expect(intlLocale()).toBe('en-US');
    expect(i18n.hasResourceBundle('en', 'settingsItems')).toBe(true);
    act(() => void (document.documentElement.lang = 'ja'));
    await waitFor(() => expect(screen.getByText('キャンセル')).toBeTruthy());
    expect(shown.filter((s) => !['取消', 'Cancel', 'キャンセル'].includes(s))).toEqual([]);
  });
});
