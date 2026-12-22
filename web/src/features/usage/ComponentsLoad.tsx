import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { Fold } from '../../ui/Fold';
import { gpuMemoryText } from '../../bridge/platformText';
import type { SystemUsage } from '../../bridge/protocol';
import { type Bar, bytesText, type Load, load, percentText, usageText } from './load';
import styles from './ComponentsLoad.module.css';

const POLL_MS = 2000;

type LoadView = Load | null | undefined;

/** Every mounted useLoad, fed by one poller: the settings page shows the same reading in its strip and its 组件 group. */
const watchers = new Set<(view: LoadView) => void>();
let current: LoadView;
let stopPoll: (() => void) | null = null;

const publish = (view: LoadView) => {
  current = view;
  for (const w of watchers) w(view);
};

function poll(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const follow = () => {
    const token = ++generation;
    clearTimeout(timer);
    if (document.visibilityState !== 'visible') return;
    let last: SystemUsage | null = null;
    const read = async () => {
      try {
        const now = await getBridge().supervisor.usage();
        if (token !== generation) return;
        publish(load(last, now));
        last = now;
      } catch {
        if (token !== generation) return;
        last = null;
        publish(null);
      }
      timer = setTimeout(read, POLL_MS);
    };
    void read();
  };
  follow();
  document.addEventListener('visibilitychange', follow);
  return () => {
    ++generation;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', follow);
  };
}

const whole = (view: LoadView) => view;

/** supervisor.usage every 2 s while the page is shown, the reading before kept for the next; a hidden page reads nothing
 *  and starts afresh when shown again. undefined until a reading arrives, null after a failed one. `pick` (module-level, so
 *  stable) keeps only what the caller shows: a reading that picks an equal value draws nothing. */
export function useLoad<T = LoadView>(enabled = true, pick: (view: LoadView) => T = whole as (view: LoadView) => T) {
  const [view, setView] = useState<T>(() => pick(undefined));
  useEffect(() => {
    if (!enabled) return;
    // Compared here: an equal value handed to setView can still draw once before React bails out.
    let shown: { value: T } | null = null;
    const watch = (v: LoadView) => {
      const value = pick(v);
      if (shown && Object.is(shown.value, value)) return;
      shown = { value };
      setView(() => value);
    };
    watchers.add(watch);
    watch(current);
    if (!stopPoll) stopPoll = poll();
    return () => {
      watchers.delete(watch);
      if (watchers.size > 0) return;
      stopPoll?.();
      stopPoll = null;
      current = undefined;
    };
  }, [enabled, pick]);
  return view;
}

type Row = { key: 'cpu' | 'memory' | 'gpu' | 'gpuMemory'; label: string; bar: Bar | null; value: string };

/** 组件's head: the machine's CPU, memory, GPU and GPU memory in use, each bar the app's parts first and other apps after
 *  them; a fold under the bars, the parts' colours its summary, holds each part's own use. */
export function LoadPanel() {
  const view = useLoad();
  return <UsagePanel view={view} />;
}

/** Shares laid end to end as widths in percent to a tenth (under a pixel, so a part of half a percent still shows), rounded
 *  at their edges so they add up to the rounded total: a reading that moves a share less than that leaves the bar's styles alone. */
function tenthPercents(shares: number[]): number[] {
  let at = 0, edge = 0;
  return shares.map((share) => {
    at += share;
    const next = Math.round(at * 1000);
    const width = next - edge;
    edge = next;
    return width / 10;
  });
}

export function UsagePanel({ view }: { view: Load | null | undefined }) {
  const { t } = useTranslation('settingsGroups');
  const waiting = t('components.load.reading');
  const absent = t('components.load.unavailable');
  if (!view) return <div className={styles.panel}>{view === null ? absent : waiting}</div>;
  const { total, members } = view;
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
  const cells = (u: Load['total']) => (
    <>
      <td>{usageText(u.cpuPercent)}</td>
      <td>{bytesText(u.memoryBytes)}</td>
      {gpuColumn && <td>{usageText(u.gpuPercent)}</td>}
      {vramColumn && <td>{u.gpuMemoryBytes === null ? '—' : bytesText(u.gpuMemoryBytes)}</td>}
    </>
  );
  return (
    <div className={styles.panel} role="group" aria-label={t('components.load.label')}>
      <div className={styles.summary}>
        <strong>{t('components.load.app', { size: members.length })}</strong>
        {members.length > 0 ? <>
          <span>CPU {usageText(total.cpuPercent)}</span>
          <span>{t('components.load.memory')} {bytesText(total.memoryBytes)}</span>
          {total.gpuPercent !== null && <span>GPU ≈ {usageText(total.gpuPercent)}</span>}
        </> : absent}
      </div>
      <div className={styles.bars}>
        {rows.map((r) => {
          const widths = r.bar ? tenthPercents([...(r.bar.split ? r.bar.parts.map((p) => p.share) : []), r.bar.others]) : [];
          return (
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
              {r.bar && r.bar.split && r.bar.parts.map((p, i) => (
                <i key={p.part} className={styles.seg} data-part={p.part} style={{ width: `${widths[i]}%` }} title={name(p.part)} />
              ))}
              {r.bar && r.bar.others > 0 && (
                <i className={styles.seg} data-part={r.bar.split ? 'others' : 'all'} style={{ width: `${widths[widths.length - 1]}%` }}
                  title={r.bar.split ? `${name('others')} ${percentText(r.bar.others)}` : undefined} />
              )}
            </span>
          </div>
          );
        })}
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
          <p className={styles.note}>{t('components.load.note')}</p>
          <div className={styles.scroll}>
            <table className={styles.uses}>
              <thead>
                <tr>
                  <th scope="col"><span className={styles.hidden}>{t('components.load.label')}</span></th>
                  <th scope="col">PID</th>
                  <th scope="col">PPID</th>
                  <th scope="col">CPU</th>
                  <th scope="col">{t('components.load.memory')}</th>
                  {gpuColumn && <th scope="col">{t('components.load.gpu')}</th>}
                  {vramColumn && <th scope="col">{gpuMemoryText()}</th>}
                </tr>
              </thead>
              <tbody>
                {uses.map((u) => [
                  <tr key={u.part} className={styles.group}>
                    <th scope="row" colSpan={3}><i className={styles.swatch} data-part={u.part} aria-hidden="true" />{name(u.part)}</th>
                    {cells(u)}
                  </tr>,
                  ...members.filter((m) => m.part === u.part).map((m) => (
                    <tr key={m.pid}>
                      <th scope="row">{m.name || '—'}</th>
                      <td>{m.pid}</td>
                      <td>{m.parentPid}</td>
                      {cells(m)}
                    </tr>
                  )),
                ])}
              </tbody>
            </table>
          </div>
        </Fold>
      )}
    </div>
  );
}
