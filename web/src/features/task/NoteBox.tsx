import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Switch } from '../../ui';
import styles from './NoteBox.module.css';

/** 补充说明：运行中补一句，或让已结束的任务按它继续。 */
interface NoteBoxProps {
  /** 当前选中的内核名，写在开关旁 */
  kernelName?: string | undefined;
  /** false：后续不经后台任务继续，内核开关不起作用，不显示 */
  kernelSwitch: boolean;
  /** 提交中 */
  busy?: boolean;
  onSubmit: (note: string, useCurrentKernel: boolean) => void;
}

export function NoteBox({ kernelName, kernelSwitch, busy, onSubmit }: NoteBoxProps) {
  const { t } = useTranslation(['features', 'common']);
  const [note, setNote] = useState('');
  const [useCur, setUseCur] = useState(true);
  const id = useId();
  return (
    <div data-stub="NoteBox" className={styles.root}>
      <label className={styles.field} htmlFor={id}>
        {t('task.note.label')}
      </label>
      <textarea id={id} className={styles.input} rows={2} value={note} placeholder={t('task.note.placeholder')} onChange={(e) => setNote(e.target.value)} />
      <div className={styles.foot}>
        {kernelSwitch && (
          <>
            <Switch size="sm" checked={useCur} label={t('task.note.useKernel')} onChange={setUseCur} />
            <span className={styles.kernel}>{kernelName ? t('task.note.useKernelNamed', { name: kernelName }) : t('task.note.useKernel')}</span>
          </>
        )}
        <span className={styles.sp} />
        <Btn variant="ghost" loading={busy} disabled={note.trim() === ''} disabledReason={t('task.note.empty')} onClick={() => onSubmit(note.trim(), useCur)}>
          {t('common:actions.continue')}
        </Btn>
      </div>
    </div>
  );
}
