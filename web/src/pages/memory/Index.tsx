import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { pickTracks, useGameClip } from '../../ui';
import { YouPlate } from '../../ui/game';
import type { Plate as PlateData } from './model';
import styles from './Index.module.css';

/** wikiGroupIn's group column: in from the left. */
const GROUPS_IN = pickTracks(gameClips.wikiGroupIn, ['groups']);

/** Left column: a nameplate or a section label, then the category cells. */
export function LeftCol({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useGameClip(GROUPS_IN, ref, { autoplay: true });
  return (
    <nav ref={ref} className={styles.lcol} data-g="groups" aria-label={label}>
      {children}
    </nav>
  );
}

/** The nameplate: what the character calls the user; it is the 档案 category's cell. `hint` says how a name gets recorded. */
export function Plate({ plate, hint, selected, onClick }: { plate: PlateData | null; hint: boolean; selected: boolean; onClick: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const name = plate == null ? '—' : plate.name;
  return (
    <div className={styles.plate}>
      <YouPlate
        micro="YOU / PROFILE"
        name={name}
        note={plate?.name != null ? t('plate.nameNote') : hint && plate != null ? t('plate.noNameHint') : undefined}
        empty={t('plate.noName')}
        label={plate?.name ? t('plate.label', { name: plate.name }) : t('common:nav.profile')}
        pressed={selected}
        onClick={onClick}
      />
    </div>
  );
}
