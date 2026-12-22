import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Switch } from '../../ui';
import styles from './RejectBox.module.css';

/** 补充要求框：任务详情和对话抽屉共用；退回先展开这一框，补充要求为空时「退回并继续」禁用。 */
export interface RejectBoxProps {
  /** reject：退回这一版并继续；continue：运行中补一句要求 */
  mode?: 'reject' | 'continue';
  /** 当前选中的内核名，写在开关旁 */
  kernelName?: string;
  /** false：后续不经后台任务继续，内核开关不起作用，不显示 */
  kernelSwitch?: boolean;
  /** 提交中 */
  busy?: boolean;
  /** 提交 */
  onSubmit?: (note: string, useCurrentKernel: boolean) => void;
  /** 收起（只有 reject 模式有） */
  onCancel?: () => void;
}

export function RejectBox({ mode = 'reject', kernelName, kernelSwitch = true, busy, onSubmit, onCancel }: RejectBoxProps) {
  const { t } = useTranslation(['features', 'common']);
  const [note, setNote] = useState('');
  const [useCur, setUseCur] = useState(true);
  const id = useId();
  const empty = note.trim() === '';
  return (
    <div data-stub="RejectBox" data-mode={mode} className={styles.root}>
      <label className={styles.field} htmlFor={id}>
        {t(mode === 'reject' ? 'task.reject.noteReject' : 'task.reject.noteContinue')}
      </label>
      <textarea
        id={id}
        className={styles.input}
        rows={mode === 'reject' ? 3 : 2}
        value={note}
        placeholder={t(mode === 'reject' ? 'task.reject.placeholderReject' : 'task.reject.placeholderContinue')}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className={styles.foot}>
        {kernelSwitch && (
          <>
            <Switch size="sm" checked={useCur} label={t('task.reject.useKernel')} onChange={setUseCur} />
            <span className={styles.kernel}>{kernelName ? t('task.reject.useKernelNamed', { name: kernelName }) : t('task.reject.useKernel')}</span>
          </>
        )}
        <span className={styles.sp} />
        {mode === 'reject' && onCancel && (
          <Btn variant="text" onClick={onCancel}>
            {t('common:actions.cancel')}
          </Btn>
        )}
        <Btn
          variant={mode === 'reject' ? 'secondary' : 'ghost'}
          loading={busy}
          disabled={empty}
          disabledReason={t('task.reject.noteEmpty')}
          onClick={() => onSubmit?.(note.trim(), useCur)}
        >
          {mode === 'reject' ? t('task.reject.submit') : t('common:actions.continue')}
        </Btn>
      </div>
    </div>
  );
}
