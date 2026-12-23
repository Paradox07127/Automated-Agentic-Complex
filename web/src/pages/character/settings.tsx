// 行为 and 画面 rows: config.json through settings.read / settings.save, controls and options from settings.schema.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { getBridge, type SettingValue } from '../../bridge';
import { saveRefused } from '../../bridge/settings';
import { bridgeFailure } from '../../domain/errorText';
import { CHAR_SETTINGS_KEY as KEY } from '../../features/character/usePreview';
import i18next from '../../i18n';
import type { ToastOptions } from '../../shell/toast';
import { Select, Switch } from '../../ui';
import { GameSeg } from '../../ui/game';
import { loadNative, type Native, type SchemaRow } from '../settings/native';
import { SettleSlider } from '../settings/SettleSlider';

/** Why settings.read failed, for the 读取设置失败 bars. */
export const readFail = (e: unknown): string => {
  const code = bridgeFailure(e).code;
  return i18next.t(code === 'config_unreadable' ? 'character:settings.configUnreadable' : code === 'not_implemented' ? 'features:character.notSupported' : 'character:settings.noResponse');
};

export function useCharSettings(enabled = true) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: KEY, queryFn: () => loadNative(getBridge()), enabled });
  // A menu changed config.json (e.g. 自由活动 flips beh.stay): read it again.
  useEffect(() => getBridge().settings.onChange(() => void qc.invalidateQueries({ queryKey: KEY })), [qc]);
  /** After a save: the written values become the read. */
  const merge = (changes: Record<string, SettingValue>) => qc.setQueryData<Native>(KEY, (n) => n && { ...n, saved: { ...n.saved, ...changes } });
  return { q, merge };
}

/** settings.save and one toast from its receipt: `ok · what happened`, or `fail：the shell's reason`. */
export async function saveSettings(
  changes: Record<string, SettingValue>,
  text: { ok: string; fail: string },
  rows: Record<string, SchemaRow>,
  toast: (message: string, opts?: ToastOptions) => void,
): Promise<boolean> {
  let res;
  try {
    res = await getBridge().settings.save(changes);
  } catch {
    toast(i18next.t('character:settings.failed', { fail: text.fail, reason: i18next.t('character:settings.noResponse') }), { severity: 'danger', persistent: true });
    return false;
  }
  if (res.error) {
    toast(i18next.t('character:settings.failed', { fail: text.fail, reason: saveRefused(res.error) }), { severity: 'danger', persistent: true });
    return false;
  }
  toast(i18next.t('character:settings.saved', { ok: text.ok, restart: i18next.t(`character:settings.restart.${res.restart}`) }));
  if (res.notApplied.length) {
    const names = i18next.t('features:character.quoted', { names: res.notApplied.map((id) => rows[id]?.label ?? id).join(i18next.t('features:character.quoteJoin')) });
    toast(i18next.t('character:settings.notApplied', { names, count: res.notApplied.length }), { severity: 'warning', persistent: true });
  }
  return true;
}

const UNIT: Record<string, () => string> = { percent: () => '%', degrees: () => '°', days: () => i18next.t('character:settings.unitDays') };
const unitOf = (format: string | undefined) => UNIT[format ?? '']?.();

/** 行为 and 画面 rows, with the settings page's controls: 开 | 关 for a toggle row, a slider for a slider row, segments for up to three
 *  options, else a dropdown. Sends the option value, never the label. */
export function gameControl(
  row: SchemaRow,
  value: SettingValue | undefined,
  disabled: boolean,
  onChange: (v: SettingValue) => Promise<boolean>,
): ReactNode {
  if (row.kind === 'toggle')
    return <Switch label={row.label} checked={value === true} disabled={disabled} onChange={onChange} />;
  if (row.kind === 'slider') {
    const k = row.format === 'percent' ? 100 : 1;
    const shown = (v: number) => Number((v * k).toFixed(6));
    return (
      <SettleSlider
        label={row.label}
        min={shown(row.min ?? 0)}
        max={shown(row.max ?? 1)}
        step={shown(row.step ?? 0.01)}
        value={shown(Number(value ?? row.default))}
        defaultValue={shown(Number(row.default))}
        unit={unitOf(row.format)}
        disabled={disabled}
        onSettle={(v) => onChange(Number((v / k).toFixed(6)))}
      />
    );
  }
  const options = row.options ?? [];
  if (options.length <= 3)
    return <GameSeg label={row.label} value={String(value)} options={options} width={segFits(options) ? undefined : 'auto'} disabled={disabled} onChange={onChange} />;
  return <Select label={row.label} value={String(value)} options={options} width={dropWidth(options)} disabled={disabled} onChange={onChange} />;
}

/** A label's width at 13 px type: a CJK character is 13 px wide, any other about 7.5 px. */
const wide = (label: string) => [...label].reduce((w, c) => w + (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(c) ? 13 : 7.5), 0);

/** Whether every label fits its share of the segment's default width (120 for two, 220 for three; 10 px padding each side).
 *  Those that do not take the width of the longest label. */
function segFits(options: ReadonlyArray<{ label: string }>): boolean {
  const room = (options.length > 2 ? 220 : 120) / options.length - 20;
  return options.every((o) => wide(o.label) <= room);
}

/** The settings page's dropdown width. */
const DROP_W = 220;

/** A dropdown's width: DROP_W, or the longest label plus the caption's 47 px of padding, gap and arrow where that is wider. */
export const dropWidth = (options: ReadonlyArray<{ label: string }>): number => Math.max(DROP_W, Math.ceil(Math.max(0, ...options.map((o) => wide(o.label))) + 47));

/** The text of a value: an option's label, 开 / 关, or a slider reading with its unit. */
export function valueText(row: SchemaRow, v: SettingValue | undefined): string {
  if (row.kind === 'toggle') return i18next.t(v === true ? 'character:settings.on' : 'character:settings.off');
  if (row.kind === 'slider') return `${Number((Number(v) * (row.format === 'percent' ? 100 : 1)).toFixed(6))}${unitOf(row.format) ?? ''}`;
  return row.options?.find((o) => o.value === String(v))?.label ?? String(v);
}
