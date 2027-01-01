import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PROACTIVE_KEY } from '../../../data/accessReset';
import i18next from '../../../i18n';
import { settled } from '../../../shell/toast';
import { Btn, IconBtn, Switch, TimeField } from '../../../ui';
import { failure, readProactiveSettings, saveProactiveSettings, type ProactiveSettings, type QuietRange } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import styles from '../groups.module.css';

/** GET/PUT /proactive/settings for 免打扰时段; `saved` is null until read, `failed` once the last read was refused. */
export function useProactiveSettings() {
  const { agentdOff } = useSettings();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: PROACTIVE_KEY, queryFn: readProactiveSettings, enabled: !agentdOff, refetchOnWindowFocus: false });
  const save = (body: Partial<ProactiveSettings>) => saveProactiveSettings(body).then((r) => void qc.setQueryData(PROACTIVE_KEY, r));
  return { saved: q.data ?? null, failed: q.isError, save };
}

export type ProactiveState = ReturnType<typeof useProactiveSettings>;

/** agentd takes at most this many quiet ranges. */
const MAX_RANGES = 8;
const DAY = 24 * 60;

/** 免打扰时段: a switch under 主动 with 添加时段 beside it; while on, one row per range with its hours. */
export function QuietHoursRow({ saved, save, disabled }: { saved: ProactiveSettings; save: ProactiveState['save']; disabled: boolean }) {
  const { t } = useTranslation(['settingsGroups', 'settings']);
  const { model } = useSettings();
  const { quiet_enabled: on, quiet_ranges: ranges } = saved;
  // A PUT replaces the ranges whole and each control names its range by row: the controls are locked while one is out.
  const [saving, setSaving] = useState(false);
  const off = disabled || saving, full = ranges.length >= MAX_RANGES;
  const put = (body: Partial<ProactiveSettings>) => {
    setSaving(true);
    void save(body)
      .then(() => settled(['quiet_hours']), (e) => model.notify({ message: t('quiet.saveFailed', { error: failure(e).text }), severity: 'danger', about: ['quiet_hours'] }))
      .finally(() => setSaving(false));
  };
  const setRange = (i: number, next: QuietRange) => put({ quiet_ranges: ranges.map((r, j) => (j === i ? next : r)) });
  // 12:00–13:00, else the first hour after it that is not already a range.
  let from = 12 * 60;
  while (ranges.some(([s, e]) => s === from && e === (from + 60) % DAY)) from = (from + 60) % DAY;
  return (
    <>
      <SetRow
        id="quiet_hours"
        title={labelOf('quiet_hours')}
        desc={t('quiet.desc')}
        indent
        control={
          <>
            <Btn disabled={off || !on || full} disabledReason={on ? full ? t('quiet.max', { max: MAX_RANGES }) : undefined : i18next.t('character:rows.offWhy', { name: labelOf('quiet_hours') })} onClick={() => put({ quiet_ranges: [...ranges, [from, (from + 60) % DAY]] })}>
              {t('quiet.add')}
            </Btn>
            <Switch checked={on} label={labelOf('quiet_hours')} disabled={off} onChange={(next) => put({ quiet_enabled: next })} />
          </>
        }
      />
      {on &&
        ranges.map(([start, end], i) => (
          <SetRow
            key={i}
            id={`quiet_range_${i}`}
            title={t('quiet.range', { n: i + 1 })}
            desc={t('settings:rowDesc.quietRange')}
            indent
            control={
              <>
                <TimeField label={t('quiet.rangeStart', { n: i + 1 })} value={start} exclude={end} disabled={off} onChange={(m) => setRange(i, [m, end])} />
                <span className={styles.t3}>–</span>
                <TimeField label={t('quiet.rangeEnd', { n: i + 1 })} value={end} exclude={start} disabled={off} onChange={(m) => setRange(i, [start, m])} />
                <IconBtn icon="close" label={t('quiet.rangeDelete', { n: i + 1 })} disabled={off || ranges.length === 1} disabledReason={ranges.length === 1 ? t('quiet.keepOne', { name: labelOf('quiet_hours') }) : undefined} onClick={(e) => e.detail < 2 && put({ quiet_ranges: ranges.filter((_, j) => j !== i) })} />
              </>
            }
          />
        ))}
    </>
  );
}
