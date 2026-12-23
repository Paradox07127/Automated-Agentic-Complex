// The shell's display language switches the page once the new language's tables have loaded.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n, { language } from '../../src/i18n';
import type { UiLanguage } from '../../../protocol/i18n/language.mts';
import { LanguageRoot } from '../../src/shell/LanguageRoot';
import { toast, ToastHost } from '../../src/shell/toast';

const shell = vi.hoisted(() => {
  const s = {
    say: undefined as unknown as (language: UiLanguage) => void,
    failed: undefined as (() => void) | undefined, hold: undefined as Promise<void> | undefined,
  };
  // The page starts in en, and the shell changes to zh-Hans while its tables load.
  window.agenticComplex = { onLanguage: (cb: typeof s.say) => { s.say = cb; cb('en'); } } as unknown as Window['agenticComplex'];
  return s;
});
vi.mock('../../src/locales/en.ts', (importOriginal) => {
  shell.say('zh-Hans');
  return importOriginal();
});
/** The first import of the ja tables fails, as a chunk renamed by an update does. */
vi.mock('../../src/locales/ja.ts', async (importOriginal) => {
  if (shell.failed) {
    shell.failed();
    shell.failed = undefined;
    throw new Error('chunk not found');
  }
  await shell.hold;
  return importOriginal();
});

/** Text read outside a hook must refresh too. */
function Plain() {
  return <span>{i18n.t('common:actions.cancel')}</span>;
}

afterEach(cleanup);
const settled = () => act(async () => {
  await vi.dynamicImportSettled();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

it('takes a change to zh-Hans that comes while the first tables load', async () => {
  await settled();
  expect(language()).toBe('zh-Hans');
  expect(document.documentElement.lang).toBe('zh-CN');
});

it('keeps the shown language when the new one fails to load, and loads it when asked again, unless another was asked for since', async () => {
  render(<LanguageRoot><Plain /></LanguageRoot>);
  const failed = new Promise<void>((resolve) => (shell.failed = resolve));
  shell.say('ja');
  await failed;
  await settled();
  expect(screen.getByText('取消')).toBeTruthy();

  let release!: () => void;
  shell.hold = new Promise<void>((resolve) => (release = resolve));
  shell.say('ja');
  shell.say('zh-Hans');
  release();
  await settled();
  expect(language()).toBe('zh-Hans');
  expect(document.documentElement.lang).toBe('zh-CN');

  await act(async () => shell.say('ja'));
  expect(await screen.findByText('キャンセル')).toBeTruthy();
  expect(document.documentElement.lang).toBe('ja');
  await act(async () => shell.say('zh-Hans'));
  await screen.findByText('取消');
});

it('closes the toasts written in the language before, but not a failure', async () => {
  render(<ToastHost />);
  act(() => (toast('已修改'), toast('没保存', { severity: 'danger' })));
  expect(screen.getByText('已修改')).toBeTruthy();
  await act(() => i18n.changeLanguage('en'));
  expect(screen.queryByText('已修改')).toBeNull();
  screen.getByText('没保存');
});

it('sets a space between Chinese and a name that begins or ends in Latin letters, and leaves Chinese names alone', async () => {
  await i18n.changeLanguage('zh-Hans');
  expect(i18n.t('userPlugins:form.saveWith', { names: i18n.t('plugins:light_ai') })).toBe('保存并打开 AI 对话');
  expect(i18n.t('userPlugins:form.saveWith', { names: i18n.t('plugins:voice') })).toBe('保存并打开语音');
  expect(i18n.t('settingsGroups:services.restart', { name: 'GPT-SoVITS v2' })).toBe('重启 GPT-SoVITS v2');
});
