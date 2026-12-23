import { useTranslation } from 'react-i18next';
import { useAttended } from '../home/watchMotion';
import type { BeltTone } from './model';
import styles from './Belt.module.css';

export interface BeltProps {
  label?: string;
  flow: boolean;
  tone: BeltTone;
}

export function Belt({ label, flow, tone }: BeltProps) {
  const attended = useAttended();
  return (
    <span className={styles.belt} data-flow={(flow && tone == null) || undefined} data-tone={tone ?? undefined} data-hidden={!attended || undefined} aria-hidden="true">
      {label && <span className={styles.label}>{label}</span>}
      <span className={styles.body} />
      <span className={styles.arrows} />
      {(tone === 'fail' || tone === 'block') && <i className={styles.stop} />}
    </span>
  );
}

export function MergeBelt({ flow, tone }: Omit<BeltProps, 'label'>) {
  const { t } = useTranslation('pipeline');
  return (
    <span className={styles.merge}>
      <span className={styles.lane} data-at="up">
        <Belt label={t('line.belt.observations')} flow={flow} tone={tone} />
      </span>
      <span className={styles.lane} data-at="low">
        <Belt flow={flow} tone={tone} />
      </span>
      <span className={styles.src}>{t('line.belt.chatsAndTasks')}</span>
    </span>
  );
}
