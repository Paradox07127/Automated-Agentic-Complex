import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Kbd, useCompact } from '../../ui';
import styles from './kit.module.css';

// The settings panel's own readouts, drawn after the game's KeySetting; fields, states, chips, keys, switches, segments and buttons are the shared ones.

/** A field-shaped readout for a stored secret that is never read back. */
export function Masked({ children }: { children: ReactNode }) {
  return (
    <span className={styles.fld} data-compact={useCompact() || undefined}>
      <span className={styles.mask}>{children}</span>
    </span>
  );
}

/** KeySetting cell: the shared key strip on an r4 rim; `warn` is a clash. */
export function KeyCell({ keys, warn, recording }: { keys?: string[]; warn?: boolean; recording?: boolean }) {
  const { t } = useTranslation('settings');
  const compact = useCompact() || undefined;
  if (recording)
    return (
      <span className={styles.key} data-rec="" data-compact={compact} role="status">
        {t('kit.recording')}
      </span>
    );
  if (!keys?.length) return <span className={styles.key} data-none="" data-compact={compact}>{t('kit.unset')}</span>;
  return (
    <span className={styles.key} data-warn={warn || undefined} data-compact={compact}>
      <Kbd variant="bar" items={[{ keys, label: '' }]} />
    </span>
  );
}
