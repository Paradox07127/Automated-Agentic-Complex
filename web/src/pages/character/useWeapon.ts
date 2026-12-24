import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type CharacterEntry } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';
import { shellReason } from '../../domain/errorText';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { settled } from '../../shell/toast';
import { previewLookChanged } from '../../features/character/usePreview';

/** Whether her weapon shows, with this page's last click ahead of the roster until it is answered, and the call that changes it;
 *  `shown` is undefined for a character without a weapon. */
export function useWeapon(ch: CharacterEntry | undefined, toast: Toast) {
  const qc = useQueryClient();
  const [asked, setAsked] = useState<{ character: string; shown: boolean }>();
  const setWeapon = (character: string, shown: boolean) => {
    const mine = { character, shown };
    setAsked(mine);
    getBridge()
      .avatar.setWeapon(character, shown)
      .then(
        () => {
          previewLookChanged();
          settled([`weapon:${character}`]);
          toast(i18next.t(shown ? 'character:weapon.shown' : 'character:weapon.hidden'));
          return qc.invalidateQueries({ queryKey: ROSTER_KEY });
        },
        (e: unknown) => toast(i18next.t('character:weapon.failed', { reason: shellReason(e) }), { severity: 'danger', about: [`weapon:${character}`] }),
      )
      .finally(() => setAsked((a) => (a === mine ? undefined : a)));
  };
  return { shown: ch?.weaponShown === undefined ? undefined : asked?.character === ch.id ? asked.shown : ch.weaponShown, setWeapon };
}
