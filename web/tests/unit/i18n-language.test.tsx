// The display language: the shell's `<html lang>` switches the page, which mounts again and reads its text in the new language.
// Only the display language's tables load at start; another loads before the page switches to it.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n, { language } from '../../src/i18n';
import { LanguageRoot } from '../../src/shell/LanguageRoot';

/** The next import of the en tables fails, as a chunk renamed by a redeploy does. */
const enChunk = vi.hoisted(() => ({ fail: undefined as (() => void) | undefined }));
vi.mock('../../src/locales/en.ts', async (importOriginal) => {
  if (enChunk.fail) {
    enChunk.fail();
    enChunk.fail = undefined;
    throw new Error('chunk not found');
  }
  return importOriginal();
});

/** Text read outside a hook must refresh too. */
function Plain() {
  return <span>{i18n.t('common:actions.cancel')}</span>;
}

function whenShown(instance: typeof i18n, lang: string) {
  if (instance.language === lang) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const changed = (value: string) => {
      if (value !== lang) return;
      instance.off('languageChanged', changed);
      resolve();
    };
    instance.on('languageChanged', changed);
  });
}

afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-Hans'));
});

describe('display language', () => {
  it('keeps the shown language when the new one fails to load, and loads it when asked again', async () => {
    render(<LanguageRoot><Plain /></LanguageRoot>);
    const failed = new Promise<void>((resolve) => { enChunk.fail = resolve; });
    await act(async () => {
      document.documentElement.lang = 'en';
      await failed;
      // Let the page handle the rejected import before asking for the same language again.
      await vi.dynamicImportSettled();
    });
    expect(language()).toBe('zh-Hans');
    expect(screen.getByText('取消')).toBeTruthy();
    await act(async () => {
      document.documentElement.lang = 'en';
      await whenShown(i18n, 'en');
    });
    expect(screen.getByText('Cancel')).toBeTruthy();
    expect(language()).toBe('en');
  });

  it('ends on the language asked for last when <html lang> changes again before the first one has loaded', async () => {
    const root = document.documentElement;
    root.lang = 'ja';
    await Promise.resolve();
    root.lang = 'zh-CN';
    await vi.dynamicImportSettled();
    expect(language()).toBe('zh-Hans');
    expect(root.lang).toBe('zh-CN');
  });

  it('follows a shell change while the starting language is still loading', async () => {
    vi.resetModules();
    vi.doMock('i18next', async (importOriginal) => {
      const real = await importOriginal<typeof import('i18next')>();
      return { ...real, default: real.default.createInstance() };
    });
    document.documentElement.lang = 'zh-CN';
    window.agenticComplex = { language: 'en' } as unknown as typeof window.agenticComplex;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const loadStarted = new Promise<void>((resolve) => (started = resolve));
    vi.doMock('../../src/locales/en.ts', async (importOriginal) => {
      started();
      await held;
      return importOriginal();
    });
    try {
      const loading = import('../../src/i18n');
      await loadStarted;
      document.documentElement.lang = 'ja';
      release();
      const mod = await loading;
      await whenShown(mod.default, 'ja');
      expect(mod.language()).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
    } finally {
      delete window.agenticComplex;
      vi.doUnmock('../../src/locales/en.ts');
      vi.doUnmock('i18next');
    }
  });
});
