// zh-Hans text says 她 / 他 / 角色 of the current character, from her package's 性别; en and ja keep their own words.
import { act, cleanup, render, screen } from '@testing-library/react';
import { useTranslation } from 'react-i18next';
import { afterEach, describe, expect, it } from 'vitest';
import enSurfaces from '../../../protocol/i18n/en/surfaces.json';
import type { CharacterEntry } from '../../src/bridge/character';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import i18n, { followCharacterGender, setCharacterGender } from '../../src/i18n';

afterEach(() => {
  cleanup();
  setCharacterGender(undefined);
});

function Say() {
  const { t } = useTranslation('surfaces');
  return <p>{t('dock.say')}</p>;
}

describe('the current character pronoun', () => {
  it('says 她 of a woman, 他 of a man and 角色 when her package does not say', () => {
    setCharacterGender('female');
    expect(i18n.t('surfaces:dock.say')).toBe('对她说点什么');
    setCharacterGender('male');
    expect(i18n.t('surfaces:dock.say')).toBe('对他说点什么');
    setCharacterGender(undefined);
    expect(i18n.t('surfaces:dock.say')).toBe('对角色说点什么');
  });

  it('a call that names another character passes her pronoun', () => {
    setCharacterGender('female');
    expect(i18n.t('surfaces:dock.say', { ta: '他' })).toBe('对他说点什么');
  });

  it('changes the text on screen when the character changes', () => {
    setCharacterGender('female');
    render(<Say />);
    expect(screen.getByText('对她说点什么')).toBeTruthy();
    act(() => setCharacterGender('male'));
    expect(screen.getByText('对他说点什么')).toBeTruthy();
  });

  it('leaves English as it is', async () => {
    try {
      await act(() => i18n.changeLanguage('en'));
      for (const g of ['female', 'male', undefined] as const) {
        setCharacterGender(g);
        expect(i18n.t('surfaces:dock.say')).toBe(enSurfaces.dock.say);
      }
    } finally {
      await act(() => i18n.changeLanguage('zh-Hans'));
    }
    setCharacterGender('male');
    expect(i18n.t('surfaces:dock.say')).toBe('对他说点什么');
  });

  it('follows the roster: the active one at start, and the new one once a switch ends', async () => {
    let active = 'si';
    const roster = async () => [{ id: 'si', gender: 'female' }, { id: 'ming', gender: 'male' }, { id: 'endmin' }]
      .map((c) => ({ ...c, active: c.id === active })) as Pick<CharacterEntry, 'id' | 'active' | 'gender'>[];
    let push: (s: RuntimeSnapshot) => void = () => {};
    const snapshot = (current: string, switching = false) => ({ character: { current, switching } }) as RuntimeSnapshot;
    const stop = followCharacterGender(roster, (cb) => {
      push = cb;
      return () => {};
    });
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对她说点什么');
    push(snapshot('si'));
    active = 'ming';
    push(snapshot('si', true));
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对她说点什么');
    push(snapshot('ming'));
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对他说点什么');
    active = 'endmin';
    push(snapshot('endmin'));
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对角色说点什么');
    stop();
  });

  it('follows the first character that arrives in a library that was empty when the page loaded', async () => {
    let list: Pick<CharacterEntry, 'active' | 'gender'>[] = [];
    let push: (s: RuntimeSnapshot) => void = () => {};
    const snapshot = (current: string | null, switching = false) => ({ character: { current, switching } }) as RuntimeSnapshot;
    const stop = followCharacterGender(async () => list, (cb) => {
      push = cb;
      return () => {};
    });
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对角色说点什么');
    push(snapshot(null));
    push(snapshot(null, true));
    list = [{ active: true, gender: 'male' }];
    push(snapshot('ming'));
    await act(async () => {});
    expect(i18n.t('surfaces:dock.say')).toBe('对他说点什么');
    stop();
  });
});
