import { useTranslation } from 'react-i18next';
import { LoadBar, StatusLamp } from '../../ui/game';
import styles from './Status.module.css';

export type StatusLine =
  | { kind: 'import'; title: string | null; stage: string; fraction: number }
  | { kind: 'sync'; who: string; stage: string; done: number; total: number; fraction: number }
  | { kind: 'note'; ok: boolean; text: string };

/** 库顶状态条：同一格一次只说一件事（导入 > 同步 > 上次导入的结果）。 */
export function Status({ line }: { line: StatusLine }) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  if (line.kind === 'note')
    return (
      <div className={styles.status} data-theme="dark">
        <span className={styles.l1} data-motion-import="" role="status">
          <StatusLamp onDark wrap state={line.ok ? 'done' : 'failed'} label={line.text} />
        </span>
      </div>
    );
  const sync = line.kind === 'sync';
  return (
    <div className={styles.status} data-theme="dark" role="status" aria-label={t(sync ? 'status.syncAria' : 'status.importAria')}>
      <span className={styles.l1}>
        <span className={styles.what}>{sync ? t('status.syncing', { who: line.who }) : line.title ? t('status.importingTitle', { title: line.title }) : t('status.importing')}</span>
        <StatusLamp onDark state="running" label={line.stage} />
        <span className={styles.sp} />
        {sync && line.total > 0 && <span className={styles.dn}>{`${line.done}/${line.total}`}</span>}
      </span>
      <LoadBar fraction={line.fraction} />
    </div>
  );
}
