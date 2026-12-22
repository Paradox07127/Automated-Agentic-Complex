import { useTranslation } from 'react-i18next';
import { useLoad } from '../../features/usage/ComponentsLoad';
import type { Load } from '../../features/usage/load';
import { SRow } from '../../ui';
import { LoadBar } from '../../ui/game';
import styles from './LoadStrip.module.css';

/** Share in use from which a bar reads 偏高 (the mockup's 78 % GPU reads 偏高, its 46 % memory 正常). */
const HIGH = 0.75;

/** A share to the whole percent its bar shows; undefined: no reading yet; null: the system gives none. */
const shown = (of: (v: Load) => number | undefined) => (view: Load | null | undefined) => {
  if (!view) return view;
  const used = of(view);
  return used === undefined ? null : Math.round(used * 100) / 100;
};
const GPU = shown((v) => v.gpu?.used);
const MEMORY = shown((v) => v.memory.used);

/** The two bars atop every group (.s-load): the machine's GPU busy share and memory in use, read every 2 s from supervisor.usage. */
export function LoadStrip() {
  const { t } = useTranslation('settings');
  const gpu = useLoad(true, GPU);
  const memory = useLoad(true, MEMORY);
  return (
    <div className={styles.strip}>
      <Gauge id="load-gpu" title={t('load.gpu')} used={gpu} />
      <Gauge id="load-memory" title={t('load.memory')} used={memory} />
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
