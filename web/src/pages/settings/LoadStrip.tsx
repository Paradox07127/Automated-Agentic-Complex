import { useTranslation } from 'react-i18next';
import { useLoad } from '../../features/usage/ComponentsLoad';
import { SRow } from '../../ui';
import { LoadBar } from '../../ui/game';
import styles from './LoadStrip.module.css';

/** Share in use from which a bar reads 偏高 (the mockup's 78 % GPU reads 偏高, its 46 % memory 正常). */
const HIGH = 0.75;

/** The two bars atop every group (.s-load): the machine's GPU busy share and memory in use, read every 2 s from supervisor.usage. */
export function LoadStrip() {
  const { t } = useTranslation('settings');
  const view = useLoad();
  // undefined: no reading yet; null: the system gives none.
  const read = (pick: (v: NonNullable<typeof view>) => number | null | undefined) => (view === undefined ? undefined : view === null ? null : (pick(view) ?? null));
  return (
    <div className={styles.strip}>
      <Gauge id="load-gpu" title={t('load.gpu')} used={read((v) => v.gpu?.used)} />
      <Gauge id="load-memory" title={t('load.memory')} used={read((v) => v.memory.used)} />
    </div>
  );
}

function Gauge({ id, title, used }: { id: string; title: string; used: number | null | undefined }) {
  const { t } = useTranslation('settings');
  const state = used === undefined ? 'reading' : used === null ? 'unavailable' : used >= HIGH ? 'high' : 'ok';
  return (
    <SRow
      id={id}
      title={title}
      marks={
        <span className={styles.state} data-state={state}>
          {t(`load.${state}`)}
        </span>
      }
      control={
        <span className={styles.bar}>
          <LoadBar variant="port" label={title} fraction={used ?? 0} ok={state === 'ok'} />
        </span>
      }
    />
  );
}
