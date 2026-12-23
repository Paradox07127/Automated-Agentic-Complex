import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { pickTracks, useGameClip } from '../../ui';
import { YouPlate } from '../../ui/game';
import styles from './Index.module.css';

const GROUPS_IN = pickTracks(gameClips.wikiGroupIn, ['groups']);

export function LeftCol({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useGameClip(GROUPS_IN, ref, { autoplay: true });
  return (
    <nav ref={ref} className={styles.lcol} data-g="groups" aria-label={label}>
      {children}
    </nav>
  );
}

/** The nameplate: what the character calls the user; it is the 档案 category's cell. `name` is null when there is none, undefined
 *  until the memories are read; `hint` says how a name gets recorded. */
export function Plate({ name, hint, selected, onClick }: { name: string | null | undefined; hint: boolean; selected: boolean; onClick: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  return (
    <div className={styles.plate}>
      <YouPlate
        micro="YOU / PROFILE"
        name={name === undefined ? '—' : name}
        note={name != null ? t('plate.nameNote') : hint && name === null ? t('plate.noNameHint') : undefined}
        empty={t('plate.noName')}
        label={name ? t('plate.label', { name }) : t('common:nav.profile')}
        pressed={selected}
        onClick={onClick}
      />
    </div>
  );
}
