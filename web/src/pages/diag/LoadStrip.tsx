import { useTranslation } from 'react-i18next';
import { type Bar, bytesText, type Load, percentText } from '../../features/usage/load';
import s from './LoadStrip.module.css';

/** The machine's four loads in one line, each part of the app in its own ink as in 组件's load. */
export function LoadStrip({ view }: { view: Load | null | undefined }) {
  const { t } = useTranslation('settingsGroups');
  const none = t(view === undefined ? 'components.load.reading' : 'components.load.unavailable');
  const cells = (['cpu', 'memory', 'gpu', 'gpuMemory'] as const).map((key) => {
    const bar: Bar | null = view?.[key] ?? null;
    // The first of two readings has no CPU share yet.
    const missing = view && key === 'cpu' ? t('components.load.reading') : none;
    return { key, label: t(`components.load.${key}`), bar, value: !bar ? missing : bar.bytes ? `${bytesText(bar.bytes.used)} / ${bytesText(bar.bytes.total)}` : percentText(bar.used) };
  });
  return (
    <div className={s.strip} role="group" aria-label={t('components.load.label')}>
      {cells.map(({ key, label, bar, value }) => (
        <span key={key} className={s.cell}>
          <span className={s.label}>{label}</span>
          <span className={s.value}>{value}</span>
          <span
            className={s.bar}
            role="meter"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={bar ? Math.round(bar.used * 100) : undefined}
            aria-valuetext={t('components.load.meter', { what: label, value })}
          >
            {bar?.parts.map((p) => (
              <i key={p.part} data-ink={p.part} style={{ width: `${(p.share * 100).toFixed(1)}%` }} title={t(`components.load.parts.${p.part}`)} />
            ))}
            {bar && <i data-ink={bar.split ? 'others' : 'all'} style={{ width: `${(bar.others * 100).toFixed(1)}%` }} title={bar.split ? t('components.load.parts.others') : undefined} />}
          </span>
        </span>
      ))}
    </div>
  );
}
