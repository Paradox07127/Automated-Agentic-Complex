import { Trans, useTranslation } from 'react-i18next';
import { ActionBar, Diamond, WhiteCapsule, YellowKey } from '../../../ui/game';
import styles from './Chain.module.css';

export interface CommitBarProps {
  offline: boolean;
  /** Why 保存 is off (切换中); null when it is not. */
  block: string | null;
  /** Unsaved changes. */
  n: number;
  /** What they are, by kind: 「池 idle.t1」「混合 cough_end」. */
  parts: string[];
  saving: boolean;
  onUndo: () => void;
  onSave: () => void;
}

/** 提交条（面板底，整屏唯一的保存）：未保存几项和分类，全部撤销、保存；没有改动时只写「已保存」。 */
export function CommitBar(p: CommitBarProps) {
  const { t } = useTranslation(['motions', 'common']);
  const live = !p.offline && p.n > 0;
  return (
    <div className={styles.commit} data-commit="">
      <ActionBar
        label={t('commit.label')}
        micro="Commit"
        left={
          p.offline ? (
            <span className={styles.st}>{t('commit.offline')}</span>
          ) : p.n > 0 ? (
            <span className={styles.st}>
              <Diamond tone="yellow" size={8} />
              <Trans t={t} i18nKey="commit.unsaved" count={p.n} components={{ b: <b /> }} />
              <span className={styles.parts}>│ {p.parts.join(' │ ')}</span>
            </span>
          ) : (
            <span className={styles.st} data-quiet="">
              {t('common:status.saved')}
            </span>
          )
        }
        {...(live
          ? {
              right: (
                <>
                  <WhiteCapsule label={t('commit.undoAll')} icon="refresh" disabled={p.saving} onClick={p.onUndo} />
                  <YellowKey label={t('common:actions.save')} icon="check" micro="Save" busy={p.saving} disabled={p.block != null} {...(p.block != null ? { disabledReason: p.block } : {})} onClick={p.onSave} />
                </>
              ),
            }
          : {})}
      />
    </div>
  );
}
