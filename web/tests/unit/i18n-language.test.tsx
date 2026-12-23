// The shell's `<html lang>` switches the page once the new language's tables have loaded.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n, { language } from '../../src/i18n';
import { LanguageRoot } from '../../src/shell/LanguageRoot';
import { toast, ToastHost } from '../../src/shell/toast';

const chunk = vi.hoisted(() => ({ failed: undefined as (() => void) | undefined, asked: undefined as (() => void) | undefined, hold: undefined as Promise<void> | undefined }));
/** The first import of the en tables fails, as a chunk renamed by an update does. */
vi.mock('../../src/locales/en.ts', async (importOriginal) => {
  if (!chunk.failed) return importOriginal();
  chunk.failed();
  chunk.failed = undefined;
  throw new Error('chunk not found');
});
vi.mock('../../src/locales/ja.ts', async (importOriginal) => {
  chunk.asked?.();
  await chunk.hold;
  return importOriginal();
});

/** Text read outside a hook must refresh too. */
function Plain() {
  return <span>{i18n.t('common:actions.cancel')}</span>;
}

afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-Hans'));
});

it('keeps the shown language when the new one fails to load, and loads it when asked again', async () => {
  render(<LanguageRoot><Plain /></LanguageRoot>);
  const failed = new Promise<void>((resolve) => (chunk.failed = resolve));
  await act(async () => {
    document.documentElement.lang = 'en';
    await failed;
    await vi.dynamicImportSettled();
  });
  expect(screen.getByText('取消')).toBeTruthy();
  await act(async () => void (document.documentElement.lang = 'en'));
  expect(await screen.findByText('Cancel')).toBeTruthy();
});

it('ends on the language asked for last when it changes again before the first one has loaded', async () => {
  let release!: () => void;
  chunk.hold = new Promise<void>((resolve) => (release = resolve));
  const asked = new Promise<void>((resolve) => (chunk.asked = resolve));
  document.documentElement.lang = 'ja';
  await asked;
  document.documentElement.lang = 'zh-CN';
  await Promise.resolve();
  release();
  await vi.dynamicImportSettled();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(language()).toBe('zh-Hans');
  expect(document.documentElement.lang).toBe('zh-CN');
});

it('closes the toasts written in the language before, but not a failure', async () => {
  render(<ToastHost />);
  act(() => (toast('已修改'), toast('没保存', { severity: 'danger' })));
  expect(screen.getByText('已修改')).toBeTruthy();
  await act(() => i18n.changeLanguage('en'));
  expect(screen.queryByText('已修改')).toBeNull();
  screen.getByText('没保存');
});
