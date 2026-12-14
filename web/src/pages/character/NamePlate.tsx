import { useTranslation } from 'react-i18next';
import { Icon } from '../../ui';
import styles from './NamePlate.module.css';

/** 名牌（游戏档案页左下）：大号白色名字带硬字影，下面「声线 · 当前声线」深色胶囊。 */
export function NamePlate({ name, voice }: { name: string; voice: string }) {
  const { t } = useTranslation('common');
  return (
    <div className={styles.plate} data-nameplate-low="">
      <b className={styles.name} title={name}>
        {name}
      </b>
      <span className={styles.voice}>
        <Icon name="mic" size={14} />
        <span>{t('nav.voiceStyle')}</span>
        <i className={styles.dot} aria-hidden="true" />
        <span className={styles.vid} title={voice}>
          {voice}
        </span>
      </span>
    </div>
  );
}
