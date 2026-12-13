import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../../../../ui';
import { DeskRow, ValueBox } from '../../DeskPanel';
import panel from '../../DeskPanel.module.css';
import styles from './RingSlot.module.css';

/** 免打扰's 自定义时长 in the wheel's place: whole minutes agentd takes (1–1440), then 开始免打扰, or 取消 back to the level. */
export function QuietCustom({ onStart, onBack }: { onStart: (minutes: number) => void; onBack: () => void }) {
  const { t } = useTranslation(['surfaces', 'common']);
  const [minutes, setMinutes] = useState(90);
  return (
    <section className={`${panel.panel} ${styles.custom}`} data-region="" data-theme="dark" aria-label={t('ring.customTitle')}>
      <DeskRow label={t('ring.customTitle')} value={<ValueBox label={t('ring.customBox')} value={minutes} min={1} max={1440} unit={t('ring.minutes')} onCommit={setMinutes} />} />
      <div className={panel.foot}>
        <Btn size="sm" variant="secondary" onClick={onBack}>
          {t('common:actions.cancel')}
        </Btn>
        <Btn size="sm" variant="primary" onClick={() => onStart(minutes)}>
          {t('ring.quietStart')}
        </Btn>
      </div>
    </section>
  );
}
