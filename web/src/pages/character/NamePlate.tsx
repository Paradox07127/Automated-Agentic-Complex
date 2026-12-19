import { useTranslation } from 'react-i18next';
import { FilePlate } from '../../ui/game';
import styles from './NamePlate.module.css';

/** 名牌（游戏档案页左下）：名字，下面「声线·当前声线」小胶囊。 */
export function NamePlate({ name, voice }: { name: string; voice: string }) {
  const { t } = useTranslation('character');
  return (
    <div className={styles.plate} data-nameplate-low="">
      <FilePlate name={name} line={t('name.plateVoice', { label: t('name.voice'), voice })} />
    </div>
  );
}
