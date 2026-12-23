import { useTranslation } from 'react-i18next';
import styles from './MoreLines.module.css';

export interface MoreLinesProps {
  total: number;
  open: boolean;
  onToggle: () => void;
  controls?: string;
}

export function MoreLines({ total, open, onToggle, controls }: MoreLinesProps) {
  const { t } = useTranslation('ui');
  return (
    <button type="button" className={styles.more} data-stub="MoreLines" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
      {open ? t('moreLines.collapse') : t('moreLines.showAll', { count: total })}
    </button>
  );
}
