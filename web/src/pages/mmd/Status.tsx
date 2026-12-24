import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn, Fold } from '../../ui';
import { LoadBar, StatusLamp } from '../../ui/game';
import type { ImportNote } from './useMmdImport';
import styles from './Status.module.css';

export type StatusLine =
  | { kind: 'import'; title: string | null; stage: string; done: number; total: number; fraction: number; stop: { stopping: boolean; onStop: () => void } | null }
  | { kind: 'sync'; who: string; stage: string; done: number; total: number; fraction: number }
  | ({ kind: 'note' } & ImportNote);

interface StatusProps {
  line: StatusLine;
  /** At the end of an import's result: 加入演出列表. */
  end?: ReactNode;
}

export function Status({ line, end }: StatusProps) {
  const { t } = useTranslation(['mmd', 'common', 'features']);
  if (line.kind === 'note')
    return (
      <div className={styles.status} data-theme="dark">
        <span className={styles.l1} data-motion-import="" role="status">
          <StatusLamp onDark wrap state={line.ok ? 'done' : 'failed'} label={line.text} />
          {end && <span className={styles.sp} />}
          {end}
        </span>
        {line.missed && line.missed.length > 0 && (
          line.missed.length === 1 && line.missed[0]!.text === '' ? <code className={styles.raw}>{line.missed[0]!.raw}</code> : (
            <Fold label={t('status.missed')} defaultOpen>
              <ul className={styles.missed} aria-label={t('status.missed')}>
                {line.missed.map((m, i) => (
                  <li key={i}>
                    {m.text}
                    {m.raw && <code className={styles.raw}>{m.raw}</code>}
                  </li>
                ))}
              </ul>
            </Fold>
          )
        )}
      </div>
    );
  const sync = line.kind === 'sync';
  return (
    <div className={styles.status} data-theme="dark" role="status" aria-label={t(sync ? 'status.syncAria' : 'status.importAria')}>
      <span className={styles.l1}>
        <span className={styles.what}>{sync ? t('status.syncing', { who: line.who }) : line.total > 0 ? t('status.importingCount', { count: line.total }) : line.title ? t('status.importingTitle', { title: line.title }) : t('status.importing')}</span>
        <StatusLamp onDark state="running" label={line.stage} />
        <span className={styles.sp} />
        {line.total > 0 && <span className={styles.dn}>{`${line.done}/${line.total}`}</span>}
        {line.kind === 'import' && line.stop && (
          <Btn variant="text" size="mini" disabled={line.stop.stopping} disabledReason={t('status.stopping')} onClick={line.stop.onStop}>
            {t('status.stop')}
          </Btn>
        )}
      </span>
      <LoadBar fraction={line.fraction} />
    </div>
  );
}
