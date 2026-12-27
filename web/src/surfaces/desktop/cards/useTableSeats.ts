import { useTranslation } from 'react-i18next';
import type { CharacterEntry } from '../../../bridge';
import { useCharacterList } from '../hooks/useActiveCharacter';
import type { Seat } from './Settle';
import type { Who } from './api';

const player = (entry: CharacterEntry): Seat => ({ name: entry.name, head: entry.head, theme: entry.portrait });

export function useTableSeats(guests: (string | null)[] = []): Record<Who, Seat> {
  const { t } = useTranslation('play');
  const list = useCharacterList();
  const active = list.find(entry => entry.active);
  const guest = (index: number) => {
    const id = guests[index];
    const entry = list.find(c => c.id === id);
    return entry ? player(entry) : { name: t('ddz.guest', { n: index + 1 }) };
  };
  return {
    user: { name: t('side.user') }, character: active ? player(active) : { name: t('side.character') },
    guest1: guest(0), guest2: guest(1),
  };
}
