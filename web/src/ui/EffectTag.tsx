import { useTranslation } from 'react-i18next';
import styles from './EffectTag.module.css';

/** 生效标签：「⟳后台」「⟳角色」平时是灰底直角签；pending 时换黄块并写「重启后生效」。 */
export interface EffectTagProps {
  /** 生效需要重启的对象 */
  target: 'backend' | 'character';
  /** 已保存未生效 */
  pending?: boolean;
}

export function EffectTag({ target, pending }: EffectTagProps) {
  const { t } = useTranslation('ui');
  return (
    <span
      className={styles.tag}
      data-stub="EffectTag"
      data-target={target}
      data-pending={pending || undefined}
      title={t(`effectTag.${target}.${pending ? 'pendingTitle' : 'title'}`)}
    >
      <span aria-hidden="true">⟳</span>
      {t(`effectTag.${target}.name`)}
      {pending && <span className={styles.pending}>│ {t('effectTag.pending')}</span>}
    </span>
  );
}
