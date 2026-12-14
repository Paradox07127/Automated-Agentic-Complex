import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../../design/gameClips.generated';
import { pickTracks, useGameClip } from '../../ui';
import { MicroLabel } from '../../ui/game';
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

/** The nameplate (operator name band): what she calls the user; it is the 档案 category's cell. `hint` says how a name gets recorded. */
export function Plate({ plate, hint, selected, onClick }: { plate: PlateData | null; hint: boolean; selected: boolean; onClick: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const none = plate != null && plate.name == null;
  return (
    <button type="button" className={styles.plate} data-theme="dark" aria-pressed={selected} data-none={none || undefined} aria-label={plate?.name ? t('plate.label', { name: plate.name }) : t('common:nav.profile')} onClick={onClick}>
      <i className={styles.bar} aria-hidden="true" />
      <span className={styles.halo} aria-hidden="true" />
      <MicroLabel>You / Profile</MicroLabel>
      <span className={styles.who}>
        <b title={plate?.name ?? undefined}>{plate == null ? '—' : (plate.name ?? t('plate.noName'))}</b>
        {plate?.name != null && <small>{t('plate.nameNote')}</small>}
      </span>
      {none && hint && <span className={styles.pkv}>{t('plate.noNameHint')}</span>}
    </button>
  );
}
