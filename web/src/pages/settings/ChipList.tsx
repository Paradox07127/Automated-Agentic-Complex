import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { BlacklistField } from '../../domain/wire';
import { Fold, IconBtn } from '../../ui';
import styles from './groups.module.css';

/** Chips shown before the fold; the fold takes the rest only when they are more than 3. */
const FOLD = 8;
const FLAT = 3;

export interface ChipEntry<F extends BlacklistField> {
  field: F;
  value: string;
}

/** The entries of an agentd list as removable chips, `lead` before them; past 8 the rest fold under `foldId`. */
export function ChipList<F extends BlacklistField>({ entries, foldId, lead, disabled, onRemove }: {
  entries: Array<ChipEntry<F>>;
  foldId: string;
  lead?: ReactNode;
  disabled: boolean;
  onRemove: (field: F, value: string) => void;
}) {
  const { t } = useTranslation('settings');
  const shown = entries.length > FOLD + FLAT ? entries.slice(0, FOLD) : entries;
  const rest = entries.slice(shown.length);
  const chip = (x: ChipEntry<F>) => (
    <span key={`${x.field}:${x.value}`} className={styles.xchip}>
      {t(`lists.prefix.${x.field as BlacklistField}`)} │ {x.value}
      <IconBtn icon="close" size="sm" label={t('lists.removeLabel', { value: x.value })} disabled={disabled} onClick={() => onRemove(x.field, x.value)} />
    </span>
  );
  return (
    <>
      <div className={styles.chips}>
        {lead}
        {shown.map(chip)}
      </div>
      {rest.length > 0 && (
        <Fold id={foldId} label={t('lists.rest')} count={rest.length} summary={rest.map((x) => x.value).join(t('listSep'))}>
          <div className={styles.chips}>{rest.map(chip)}</div>
        </Fold>
      )}
    </>
  );
}
