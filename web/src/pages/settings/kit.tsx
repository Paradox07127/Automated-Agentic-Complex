import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Kbd, useCompact } from '../../ui';
import styles from './kit.module.css';

// The settings panel's own readouts, drawn after the game's DisabledBtn and KeySetting; fields, states, chips, keys, switches, segments and buttons are the shared ones.

/** A field-shaped readout for a stored secret that is never read back. */
export function Masked({ children }: { children: ReactNode }) {
  return (
    <span className={styles.fld} data-compact={useCompact() || undefined}>
      <span className={styles.mask}>{children}</span>
    </span>
  );
}

/** DisabledBtn: the whole control swapped for a plate with a ban sign and the reason. */
export function Dis({ children, link }: { children: ReactNode; link?: { label: string; onClick: () => void } }) {
  return (
    <span className={styles.dis} role="note">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path fillRule="evenodd" d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zM6.6 8.7a6.5 6.5 0 0 0 8.7 8.7zM8.7 6.6l8.7 8.7a6.5 6.5 0 0 0-8.7-8.7z" fill="currentColor" />
      </svg>
      <span>{children}</span>
      {link && (
        <Btn variant="link" onClick={link.onClick}>
          {link.label}
        </Btn>
      )}
    </span>
  );
}

/** KeySetting cell: the shared key strip on an r4 rim; `warn` is a clash. */
export function KeyCell({ keys, warn, recording, none }: { keys?: string[]; warn?: boolean; recording?: boolean; none?: boolean }) {
  const { t } = useTranslation('settings');
  const compact = useCompact() || undefined;
  if (recording)
    return (
      <span className={styles.key} data-rec="" data-compact={compact} role="status">
        {t('kit.recording')}
      </span>
    );
  if (none || !keys?.length) return <span className={styles.key} data-none="" data-compact={compact}>{t('kit.unset')}</span>;
  return (
    <span className={styles.key} data-warn={warn || undefined} data-compact={compact}>
      <Kbd variant="bar" items={[{ keys, label: '' }]} />
    </span>
  );
}
