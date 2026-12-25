import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../../ui';
import styles from './NoteBox.module.css';

/** 补充说明：运行中补一句，或让已结束的任务按它继续。 */
interface NoteBoxProps {
  /** 已写的字 */
  value: string;
  onChange: (text: string) => void;
  /** 提交中 */
  busy?: boolean;
  onSubmit: (note: string) => void;
}

export function NoteBox({ value, onChange, busy, onSubmit }: NoteBoxProps) {
  const { t } = useTranslation(['features', 'common']);
  const id = useId();
  return (
    <div data-stub="NoteBox" className={styles.root}>
      <label className={styles.field} htmlFor={id}>
        {t('task.note.label')}
      </label>
      <textarea id={id} className={styles.input} rows={2} value={value} placeholder={t('task.note.placeholder')} onChange={(e) => onChange(e.target.value)} />
      <div className={styles.foot}>
        <span className={styles.sp} />
        <Btn variant="ghost" loading={busy} disabled={value.trim() === ''} disabledReason={t('task.note.empty')} onClick={() => onSubmit(value.trim())}>
          {t('common:actions.continue')}
        </Btn>
      </div>
    </div>
  );
}
