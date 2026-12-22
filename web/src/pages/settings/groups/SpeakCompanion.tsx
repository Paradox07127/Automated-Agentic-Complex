import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { Btn, IconBtn, Switch, TimeField } from '../../../ui';
import { failure, readProactiveSettings, saveProactiveSettings, type QuietRange } from '../api';
import { useSettings } from '../ctx';
import { labelOf } from '../registry';
import { SetRow } from '../SetRow';
import styles from '../groups.module.css';

/** GET/PUT /proactive/settings, held by SpeakGroup for 主动开口 (companion_mode) and 免打扰时段; `on` and `quiet` are null until read,
 *  `failed` once the last read was refused. */
export function useProactiveSettings() {
  const { agentdOff } = useSettings();
  const [on, setOn] = useState<boolean | null>(null);
  const [quiet, setQuiet] = useState<Quiet | null>(null);
  const [failed, setFailed] = useState(false);
  const [quietSaving, setQuietSaving] = useState(false);
  // Read again when agentd comes back.
  useEffect(() => {
    if (agentdOff) return;
    let live = true;
    readProactiveSettings().then(
      (r) => {
        if (!live) return;
        setOn(r.companion_mode);
        setQuiet({ enabled: r.quiet_enabled, ranges: r.quiet_ranges });
        setFailed(false);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [agentdOff]);
  const saveCompanion = (next: boolean) => saveProactiveSettings({ companion_mode: next }).then((r) => setOn(r.companion_mode));
  // A PUT replaces the ranges whole and each control names its range by row: the controls are locked while one is out.
  const saveQuiet = (body: { quiet_enabled?: boolean; quiet_ranges?: QuietRange[] }) => {
    setQuietSaving(true);
    return saveProactiveSettings(body)
      .then((r) => setQuiet({ enabled: r.quiet_enabled, ranges: r.quiet_ranges }))
      .finally(() => setQuietSaving(false));
  };
  return { on, quiet, quietSaving, failed, saveCompanion, saveQuiet };
}

type Quiet = { enabled: boolean; ranges: QuietRange[] };

export type ProactiveState = ReturnType<typeof useProactiveSettings>;

/** agentd takes at most this many quiet ranges. */
const MAX_RANGES = 8;

/** 免打扰时段: a switch under 主动 with 添加时段 beside it; while on, one row per range with its hours. */
export function QuietHoursRow({ ps, disabled }: { ps: ProactiveState; disabled: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const { model } = useSettings();
  const { quiet } = ps;
  const off = disabled || ps.quietSaving;
  const save =(body: { quiet_enabled?: boolean; quiet_ranges?: QuietRange[] }) =>
    void ps.saveQuiet(body).catch((e) => model.notify({ message: t('quiet.saveFailed', { error: failure(e).text }), severity: 'danger', persistent: true }));
  if (quiet == null) {
    return (
      <SetRow
        id="quiet_hours"
        title={labelOf('quiet_hours')}
        indent
        control={
          <span className={styles.t3} title={t('quiet.unreadTitle')}>
            {t('shared.unread')}
          </span>
        }
      />
    );
  }
  const { ranges } = quiet;
  const setRange = (i: number, next: QuietRange) => save({ quiet_ranges: ranges.map((r, j) => (j === i ? next : r)) });
  // 12:00–13:00, else the first hour after it that is not already a range.
  let from = 12 * 60;
  while (ranges.some(([s, e]) => s === from && e === (from + 60) % (24 * 60))) from = (from + 60) % (24 * 60);
  const timeMenu = (label: string, value: number, other: number, pick: (m: number) => void) => (
    <TimeField label={label} value={value} exclude={other} disabled={off} onChange={pick} />
  );
  return (
    <>
      <SetRow
        id="quiet_hours"
        title={labelOf('quiet_hours')}
        desc={t('quiet.desc')}
        indent
        control={
          <>
            <Btn disabled={off || !quiet.enabled || ranges.length >= MAX_RANGES} onClick={() => save({ quiet_ranges: [...ranges, [from, (from + 60) % (24 * 60)]] })}>
              {t('quiet.add')}
            </Btn>
            <Switch checked={quiet.enabled} label={labelOf('quiet_hours')} disabled={off} onChange={(on) => save({ quiet_enabled: on })} />
          </>
        }
      />
      {quiet.enabled &&
        ranges.map(([start, end], i) => (
          <SetRow
            key={i}
            id={`quiet_range_${i}`}
            title={t('quiet.range', { n: i + 1 })}
            desc={i18next.t('settings:rowDesc.quietRange')}
            indent
            control={
              <>
                {timeMenu(t('quiet.rangeStart', { n: i + 1 }), start, end, (m) => setRange(i, [m, end]))}
                <span className={styles.t3}>–</span>
                {timeMenu(t('quiet.rangeEnd', { n: i + 1 }), end, start, (m) => setRange(i, [start, m]))}
                <IconBtn icon="close" label={t('quiet.rangeDelete', { n: i + 1 })} disabled={off || ranges.length === 1} onClick={() => save({ quiet_ranges: ranges.filter((_, j) => j !== i) })} />
              </>
            }
          />
        ))}
    </>
  );
}
