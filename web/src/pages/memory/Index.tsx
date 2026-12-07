import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MicroLabel } from '../../ui/game';
import type { Plate as PlateData } from './model';
import styles from './Index.module.css';

/** Left column: a nameplate or a section label, then the category cells. */
export function LeftCol({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav className={styles.lcol} aria-label={label}>
      {children}
    </nav>
  );
}

/** The nameplate (operator name band): what she calls the user, the birthday and place; it is the 档案 category's cell. */
export function Plate({ plate, selected, onClick }: { plate: PlateData | null; selected: boolean; onClick: () => void }) {
  const { t } = useTranslation(['memory', 'common']);
  const none = plate != null && plate.name == null;
  const fields = plate ? [plate.birthday && t('plate.birthday', { date: plate.birthday }), plate.place, t('plate.total', { count: plate.about })].filter(Boolean).join(' │ ') : '—';
  return (
    <button type="button" className={styles.plate} data-theme="dark" aria-pressed={selected} data-none={none || undefined} aria-label={plate?.name ? t('plate.label', { name: plate.name }) : t('common:nav.profile')} onClick={onClick}>
      <i className={styles.bar} aria-hidden="true" />
      <span className={styles.halo} aria-hidden="true" />
      <MicroLabel>You / Profile</MicroLabel>
      <span className={styles.who}>
        <b title={plate?.name ?? undefined}>{plate == null ? '—' : (plate.name ?? t('plate.noName'))}</b>
        {plate?.name != null && <small>{t('plate.nameNote')}</small>}
      </span>
      <span className={styles.pkv} title={none ? undefined : fields}>{none ? t('plate.noNameHint') : fields}</span>
    </button>
  );
}
