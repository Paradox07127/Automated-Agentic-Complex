// The display language: the shell's `<html lang>` switches the page, which mounts again and reads its text in the new language.
// Only the display language's tables load at start; another loads before the page switches to it.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n, { language } from '../../src/i18n';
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
});

describe('display language while the first tables load', () => {
  /** Loads the module afresh, on its own i18next, in a page whose shell language is en, running `meanwhile` while the en
   * tables are still loading. */
  async function bootInEn(meanwhile: () => void) {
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
    const loading = import('../../src/i18n');
    await loadStarted;
    meanwhile();
    release();
    const mod = await loading;
    await settle();
    delete window.agenticComplex;
    vi.doUnmock('i18next');
    expect(mod.default).not.toBe(i18n);
    return mod;
  }

  it('switches to the language the shell set while the start language was still loading', async () => {
    const mod = await bootInEn(() => void (document.documentElement.lang = 'ja'));
    await waitFor(() => expect(mod.language()).toBe('ja'));
    expect(document.documentElement.lang).toBe('ja');
  });
});
