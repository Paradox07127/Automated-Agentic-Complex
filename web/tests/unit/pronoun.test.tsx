// zh-Hans text says 她 / 他 / 角色 of the current character, from her package's 性别; en and ja keep their own words.
import { act, cleanup, render } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { afterEach, expect, it } from 'vitest';
import i18n, { setCharacterGender } from '../../src/i18n';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/locales/en';

afterEach(async () => {
  cleanup();
  setCharacterGender(undefined);
  await act(() => i18n.changeLanguage('zh-Hans'));
});

function Say() {
  const { t } = useTranslation('surfaces');
  return <p>{t('dock.say')}</p>;
}

it('the text on screen follows the current character\'s gender, and other languages keep their own words', async () => {
  const { container } = render(<Say />);
  for (const [gender, text] of [[null, '对角色说点什么'], ['female', '对她说点什么'], ['male', '对他说点什么']] as const) {
    act(() => setCharacterGender(gender));
    expect(container.textContent).toBe(text);
  }
  await act(() => i18n.changeLanguage('en'));
  expect(container.textContent).not.toMatch(/[他她]/);
});
