// zh-Hans text says 她 / 他 / 角色 of the current character, from her package's 性别; en and ja keep their own words.
import { act, cleanup, render } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { afterEach, expect, it } from 'vitest';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import i18n, { followCharacterGender, setCharacterGender } from '../../src/i18n';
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

it('the text on screen follows the character: at start, once a switch ends, and in another language', async () => {
  let active: string | null = null;
  const roster = async () => ([{ id: 'si', gender: 'female' }, { id: 'ming', gender: 'male' }, { id: 'endmin' }] as const).map((c) => ({ ...c, active: c.id === active }));
  let push: (s: RuntimeSnapshot) => void = () => {};
  const stop = followCharacterGender(roster, (cb) => ((push = cb), () => {}));
  const { container } = render(<Say />);
  const at = (current: string | null, switching = false) => act(async () => push({ character: { current, switching } } as RuntimeSnapshot));
  await at(null);
  expect(container.textContent).toBe('对角色说点什么');
  active = 'si';
  await at('si');
  expect(container.textContent).toBe('对她说点什么');
  active = 'ming';
  await at('si', true);
  expect(container.textContent).toBe('对她说点什么');
  await at('ming');
  expect(container.textContent).toBe('对他说点什么');
  await act(() => i18n.changeLanguage('en'));
  expect(container.textContent).not.toMatch(/[他她]/);
  stop();
});
