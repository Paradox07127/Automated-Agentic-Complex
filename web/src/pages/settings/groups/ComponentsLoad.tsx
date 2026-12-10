import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../../bridge';
import { Fold } from '../../../ui/Fold';
import { gpuMemoryText } from '../../../bridge/platformText';
import type { SystemUsage } from '../../../bridge/protocol';
import { type Bar, bytesText, type Load, load, percentText } from './load';
import styles from './ComponentsLoad.module.css';

const POLL_MS = 2000;

/** supervisor.usage every 2 s while the page is shown, the reading before kept for the next; a hidden page reads nothing
 *  and starts afresh when shown again. null until a reading arrives and after a failed one. */
function useLoad(): Load | null {
  const [view, setView] = useState<Load | null>(null);
  useEffect(() => {
    let last: SystemUsage | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let live = true;
    const read = () =>
      void getBridge().supervisor.usage().then(
        (now) => {
          if (!live) return;
          setView(load(last, now));
          last = now;
        },
        () => live && setView(null),
      );
    const follow = () => {
      clearInterval(timer);
      timer = undefined;
      last = null;
      if (document.visibilityState !== 'visible') return;
      read();
      timer = setInterval(read, POLL_MS);
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', follow);
    };
  }, []);
  return view;
}

type Row = { key: 'cpu' | 'memory' | 'gpu' | 'gpuMemory'; label: string; bar: Bar | null; value: string };

/** 组件's head: the machine's CPU, memory, GPU and GPU memory in use, each bar the app's parts first and other apps after
 *  them; a fold under the bars, the parts' colours its summary, holds each part's own use. */
export function LoadPanel() {
  const { t } = useTranslation('settingsGroups');
  const view = useLoad();
  if (view === null) return null;
  const waiting = t('components.load.reading');
  const absent = t('components.load.unavailable');
  const name = (part: string) => t(`components.load.parts.${part as 'others'}`);
  const memoryValue = (bar: Bar | null) => (bar?.bytes ? `${bytesText(bar.bytes.used)} / ${bytesText(bar.bytes.total)}` : absent);
  const rows: Row[] = [
    { key: 'cpu', label: t('components.load.cpu'), bar: view.cpu, value: view.cpu ? percentText(view.cpu.used) : waiting },
    { key: 'memory', label: t('components.load.memory'), bar: view.memory, value: memoryValue(view.memory) },
    { key: 'gpu', label: t('components.load.gpu'), bar: view.gpu, value: view.gpu ? percentText(view.gpu.used) : absent },
    { key: 'gpuMemory', label: gpuMemoryText(), bar: view.gpuMemory, value: memoryValue(view.gpuMemory) },
  ];
  const uses = view.uses;
  const gpuColumn = uses.some((u) => u.gpuPercent !== null);
  const vramColumn = uses.some((u) => u.gpuMemoryBytes !== null);
  const others = {
    cpu: view.cpu ? percentText(view.cpu.others) : '—',
    memory: bytesText(view.memory.others * view.memory.bytes!.total),
    gpu: view.gpu?.split ? percentText(view.gpu.others) : '—',
    vram: view.gpuMemory?.split ? bytesText(view.gpuMemory.others * view.gpuMemory.bytes!.total) : '—',
  };
  return (
    <div className={styles.panel} role="group" aria-label={t('components.load.label')}>
      <div className={styles.bars}>
        {rows.map((r) => (
          <div key={r.key} className={styles.cell}>
            <span className={styles.head}>
              <span className={styles.label}>{r.label}</span>
              <span className={styles.value} data-absent={r.bar === null || undefined}>{r.value}</span>
            </span>
            <span
              className={styles.bar}
              role="meter"
              aria-label={r.label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={r.bar ? Math.round(r.bar.used * 100) : undefined}
              aria-valuetext={t('components.load.meter', { what: r.label, value: r.value })}
            >
              {r.bar && r.bar.split && r.bar.parts.map((p) => (
                <i key={p.part} className={styles.seg} data-part={p.part} style={{ width: `${p.share * 100}%` }} title={`${name(p.part)} ${percentText(p.share)}`} />
              ))}
              {r.bar && r.bar.others > 0 && (
                <i className={styles.seg} data-part={r.bar.split ? 'others' : 'all'} style={{ width: `${r.bar.others * 100}%` }}
                  title={r.bar.split ? `${name('others')} ${percentText(r.bar.others)}` : undefined} />
              )}
            </span>
          </div>
        ))}
      </div>
      {uses.length > 0 && (
        <Fold
          id="components-load"
          label={t('components.load.label')}
          rule={false}
          summary={[...uses.map((u) => u.part), 'others'].map((part) => (
            <span key={part} className={styles.key}><i className={styles.swatch} data-part={part} aria-hidden="true" />{name(part)}</span>
          ))}
        >
          <table className={styles.uses}>
            <thead>
              <tr>
                <th scope="col"><span className={styles.hidden}>{t('components.load.label')}</span></th>
                <th scope="col">{t('components.load.cpu')}</th>
                <th scope="col">{t('components.load.memory')}</th>
                {gpuColumn && <th scope="col">{t('components.load.gpu')}</th>}
                {vramColumn && <th scope="col">{gpuMemoryText()}</th>}
              </tr>
            </thead>
            <tbody>
              {uses.map((u) => (
                <tr key={u.part}>
                  <th scope="row"><i className={styles.swatch} data-part={u.part} aria-hidden="true" />{name(u.part)}</th>
                  <td>{u.cpuPercent === null ? '—' : percentText(u.cpuPercent / 100)}</td>
                  <td>{bytesText(u.memoryBytes)}</td>
                  {gpuColumn && <td>{u.gpuPercent === null ? '—' : percentText(u.gpuPercent / 100)}</td>}
                  {vramColumn && <td>{u.gpuMemoryBytes === null ? '—' : bytesText(u.gpuMemoryBytes)}</td>}
                </tr>
              ))}
              <tr>
                <th scope="row"><i className={styles.swatch} data-part="others" aria-hidden="true" />{name('others')}</th>
                <td>{others.cpu}</td>
                <td>{others.memory}</td>
                {gpuColumn && <td>{others.gpu}</td>}
                {vramColumn && <td>{others.vram}</td>}
              </tr>
            </tbody>
          </table>
        </Fold>
      )}
    </div>
  );
}
