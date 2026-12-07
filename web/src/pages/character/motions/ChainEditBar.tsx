import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Dialog } from '../../../ui';
import { WhiteCapsule } from '../../../ui/game';
import type { ChainOutcome } from './useChainEdit';
import styles from './Edit.module.css';

export interface ChainEditBarProps {
  /** Edits in the proposal. */
  n: number;
  /** Why 检查 and 应用 are greyed out; null while they work. */
  block: string | null;
  busy: 'check' | 'apply' | null;
  outcome: ChainOutcome | null;
  /** In Chinese, the problems not shown beside a segment. */
  general: string[];
  onCheck: () => void;
  onApply: () => void;
  onDiscard: () => void;
}

/** 结构提案带（橙色斜纹，提交条上方）：检查、应用到角色包（重建）先确认、放弃改动，和上次检查或应用的结果。 */
export function ChainEditBar(p: ChainEditBarProps) {
  const { t } = useTranslation(['motions', 'common']);
  const [asking, setAsking] = useState(false);
  const off = p.block != null || p.n === 0 || p.busy != null;
  const reason = p.block ?? (p.n === 0 ? t('editBar.noChanges') : undefined);
  const check = p.outcome && 'check' in p.outcome ? p.outcome.check : null;
  const changed = check?.graph_changes ? new Set(Object.values(check.graph_changes).flat()).size : 0;
  return (
    <div className={styles.prop} data-chain-edit="" role="group" aria-label={t('editBar.label')}>
      <div className={styles.pr}>
        <b>{t('editBar.head', { count: p.n })}</b>
        <span className={styles.note}>{t('editBar.note')}</span>
        <span className={styles.sp} />
        <WhiteCapsule label={p.busy === 'check' ? t('editBar.checking') : t('editBar.check')} icon="check" size="sm" disabled={off} disabledReason={reason} onClick={p.onCheck} />
        <WhiteCapsule label={p.busy === 'apply' ? t('editBar.rebuilding') : t('editBar.apply')} icon="sync" tone="accent" size="sm" disabled={off} disabledReason={reason} onClick={() => setAsking(true)} />
        <WhiteCapsule label={t('editBar.discard')} icon="close" size="sm" disabled={p.n === 0 || p.busy != null} onClick={p.onDiscard} />
      </div>
      {p.block != null && (
        <span className={styles.sub} data-block="">
          {p.block}
        </span>
      )}
      {check?.ok && (
        <span className={styles.sub} data-check="ok">
          {t('editBar.checkOk', { count: changed })}
        </span>
      )}
      {p.outcome && 'failed' in p.outcome && (
        <span className={styles.why} role="alert">
          {p.outcome.failed}
        </span>
      )}
      {p.general.length > 0 && (
        <ul className={styles.problems} data-problems="">
          {p.general.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      )}
      <Dialog
        open={asking}
        title={t('editBar.apply')}
        onClose={() => setAsking(false)}
        footer={
          <>
            <Btn variant="secondary" onClick={() => setAsking(false)}>
              {t('common:actions.cancel')}
            </Btn>
            <Btn
              variant="primary"
              disabled={off}
              {...(reason ? { disabledReason: reason } : {})}
              onClick={() => {
                setAsking(false);
                p.onApply();
              }}
            >
              {t('editBar.rebuild')}
            </Btn>
          </>
        }
      >
        <p>{t('editBar.confirmRebuild', { count: p.n })}</p>
        <p>{t('editBar.confirmWait')}</p>
      </Dialog>
    </div>
  );
}
