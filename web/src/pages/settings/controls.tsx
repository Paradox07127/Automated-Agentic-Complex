import { Field, NumberField, parseTime, PresetField, Select, Switch, TimeField, timeText, useCompact, type TimePrecision } from '../../ui';
import { GameSeg } from '../../ui/game';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { useSettings } from './ctx';
import { targetOf, type Opt } from './fields';
import { optionsOf } from './native';
import { labelOf, pluginOffText } from './registry';
import { SettleSlider } from './SettleSlider';
import styles from './groups.module.css';

/** A settings dropdown's width (.g-drop.w). */
const DROP_W = 220;

/** GameSeg's own width (120 for two segments, 220 for more), or wider where the longest label would not fit every segment:
 *  13 px a CJK character and 7.5 px any other at the 13 px font, 20 px of padding a segment. */
function segWidth(opts: Opt[], asked?: number): number {
  const fit = opts.length * Math.max(0, ...opts.map((o) => [...o.label].reduce((w, ch) => w + (ch > '\u2e7f' ? 13 : 7.5), 20)));
  return Math.max(asked ?? (opts.length > 2 ? 220 : 120), Math.ceil(fit));
}

/** A slider row's unit by its schema format. */
const UNIT: Record<string, string> = {
  percent: '%',
  points: '%',
  degrees: '°',
  get days() {
    return i18next.t('settings:controls.days');
  },
};

/**
 * Control factories bound to the settings model: each reads the draft-or-saved value and writes through `model.set`. Native rows take their options from the schema.
 * An agentd row is read-only while agentd is down, and one agentd has not answered for is read-only too: a switch, segments or a
 * dropdown read「未读到」in its place, saying why (both AI plug-ins off, or not read yet).
 */
export function useControls() {
  const { model, ro: groupRo, roReason, agentdOff, demo, item, native, schema } = useSettings();
  const plugins = usePlugins();
  // The narrow column's segments and dropdowns are as wide as their words.
  const compact = useCompact();
  const v = model.value;
  const unread = (id: string) => targetOf(id) != null && v(id) === undefined;
  const unreadWhy = (label: string) => (chatRuns(plugins) ? i18next.t('settings:controls.unreadTip', { label }) : pluginOffText('light_ai'));
  const lock = (id: string) => groupRo || (agentdOff && targetOf(id) != null) || unread(id);
  const why = (id: string, reason?: string) =>
    groupRo ? roReason : agentdOff && targetOf(id) != null ? i18next.t('settings:controls.offReason') : unread(id) ? unreadWhy(labelOf(id)) : reason;
  const opts = (id: string, given?: Opt[]) => given ?? optionsOf(native?.rows[id] ?? schema?.[id]);
  const unreadMark = (label: string) => (
    <span className={styles.t3} title={unreadWhy(label)}>
      {i18next.t('settings:controls.unread')}
    </span>
  );
  return {
    /** 「未读到」 in place of a control whose agentd value is not read. */
    unread: unreadMark,
    /** `set` in place of writing the row alone. */
    toggle: (id: string, label = labelOf(id), dis?: boolean, reason?: string, set?: (on: boolean) => void) =>
      unread(id) ? unreadMark(label) : (
        <Switch checked={v(id) === true} label={label} disabled={lock(id) || dis} disabledReason={why(id, reason)} onChange={set ?? ((on) => model.set(id, on))} />
      ),
    /** `width`: px in place of GameSeg's 120 for two segments and 220 for three or more; widened to fit the labels either way. */
    seg: (id: string, given?: Opt[], dis?: boolean, label = labelOf(id), width?: number) =>
      unread(id) ? unreadMark(label) : (
        <GameSeg label={label} value={String(v(id) ?? '')} options={opts(id, given)} width={compact ? undefined : segWidth(opts(id, given), width)} disabled={lock(id) || dis} onChange={(x) => model.set(id, x)} />
      ),
    /** `set` in place of writing the row alone. */
    select: (id: string, given?: Opt[], risky: string[] = [], dis?: boolean, label = labelOf(id), set?: (v: string) => void) => unread(id) ? unreadMark(label) : (
      <Select
        label={label}
        width={compact ? undefined : DROP_W}
        value={String(v(id) ?? '')}
        options={opts(id, given).map((o) => ({ value: o.value, label: o.label, risky: risky.includes(o.value) }))}
        open={demo === 'dropdown-open' && (item ?? 'replyLang') === id}
        disabled={lock(id) || dis}
        onChange={set ?? ((x) => model.set(id, x))}
      />
    ),
    /** Free text written on blur or Enter (model ids, URLs). */
    text: (id: string, label: string, placeholder?: string, dis?: boolean) => (
      <Field
        key={`${id}:${String(v(id) ?? '')}`}
        label={label}
        placeholder={placeholder}
        defaultValue={String(v(id) ?? '')}
        disabled={lock(id) || dis}
        onBlur={(e) => e.currentTarget.value !== String(v(id) ?? '') && model.set(id, e.currentTarget.value.trim())}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
    ),
    /** A number in [min, max] written on blur or Enter, clamped; `nullable`: empty is null (不限). Text that is no number goes back to the saved value. `unread`: a row agentd has not answered for shows min. */
    num: (id: string, o: { min: number; max: number; step?: number; nullable?: boolean; int?: boolean; prefix?: string; unit?: string; format?: (n: number) => string; snap?: boolean; unread?: boolean }, dis?: boolean, reason?: string) => {
      const x = v(id);
      return (
        <NumberField
          label={labelOf(id)}
          value={typeof x === 'number' ? x : null}
          min={o.min}
          max={o.max}
          step={o.step}
          int={o.int}
          nullable={o.nullable}
          prefix={o.prefix}
          unit={o.unit}
          format={o.format}
          snap={o.snap}
          unread={o.unread && unread(id)}
          disabled={lock(id) || dis}
          disabledReason={why(id, reason)}
          onChange={(n) => model.set(id, n)}
        />
      );
    },
    /** A native slider row: its range, step and unit from the schema; a typed value is kept as typed. */
    slider: (id: string, dis?: boolean, label = labelOf(id)) => {
      const row = native?.rows[id] ?? schema?.[id];
      const k = row?.format === 'percent' ? 100 : 1;
      const at = (n: unknown) => Number((Number(n) * k).toFixed(6));
      return (
        <SettleSlider
          label={label}
          value={at(v(id) ?? row?.default ?? row?.min ?? 0)}
          min={at(row?.min ?? 0)}
          max={at(row?.max ?? 1)}
          step={at(row?.step ?? 1)}
          defaultValue={row?.default == null ? undefined : at(row.default)}
          unit={UNIT[row?.format ?? '']}
          disabled={lock(id) || dis}
          onSettle={(n) => model.set(id, Number((n / k).toFixed(6)))}
        />
      );
    },
    /** A time of day: `hour` rows hold the hour (0–23), `minute` rows `HH:MM`. */
    time: (id: string, precision: TimePrecision, dis?: boolean, label = labelOf(id)) => {
      const x = v(id);
      const at = precision === 'hour' ? (typeof x === 'number' ? x * 60 : null) : typeof x === 'string' ? parseTime(x) : null;
      return (
        <TimeField
          label={label}
          value={at}
          precision={precision}
          disabled={lock(id) || dis}
          onChange={(m) => model.set(id, precision === 'hour' ? m / 60 : timeText(m))}
        />
      );
    },
    /** Common values as capsules and 自定义 for any number in [min, max]. */
    preset: (id: string, presets: Opt[], o: { min: number; max: number; step?: number; int?: boolean; unit?: string }, dis?: boolean, label = labelOf(id)) => {
      const x = v(id);
      return (
        <PresetField
          label={label}
          presets={presets}
          value={typeof x === 'number' ? x : String(x ?? '')}
          min={o.min}
          max={o.max}
          step={o.step}
          int={o.int}
          unit={o.unit}
          disabled={lock(id) || dis}
          onChange={(n) => n != null && model.set(id, n)}
        />
      );
    },
  };
}
