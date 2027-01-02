import { Field, NumberField, Select, Switch, useCompact } from '../../ui';
import { GameSeg } from '../../ui/game';
import type { SettingValue } from '../../bridge';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { useSettings } from './ctx';
import { targetOf, type Opt } from './fields';
import { optionsOf, type SchemaRow } from './native';
import { labelOf, pluginOffText } from './registry';
import { SettleSlider } from './SettleSlider';
import styles from './groups.module.css';

/** What a label takes at 13 px type: 13 px a CJK character, 7.5 px any other. */
const wide = (label: string) => [...label].reduce((w, ch) => w + (ch > '\u2e7f' ? 13 : 7.5), 0);
const DROP_W = 220;
/** A dropdown that shows its longest option whole: 47 px of padding, gap and arrow. */
const dropWidth = (options: Opt[]) => Math.max(DROP_W, Math.ceil(Math.max(0, ...options.map((o) => wide(o.label))) + 47));
/** The widest segment that fits beside its title and marks in the page's narrowest window. */
const SEG_MAX = 340;

/** One of `options`: up to four as a segment while their labels fit in SEG_MAX, else a dropdown. `width`: px in place of GameSeg's own. `listed`: options read at run time, always a dropdown. */
function Choice({ options, width, listed, onChange, ...rest }: { label: string; value: string; options: Opt[]; width?: number; listed?: boolean; disabled?: boolean; disabledReason?: string | undefined; onChange: (v: string) => void }) {
  // The narrow column's segments and dropdowns are as wide as their words.
  const compact = useCompact();
  const longest = Math.max(0, ...options.map((o) => wide(o.label)));
  // 10 px beside a segment's label on each side.
  const seg = Math.ceil(options.length * (longest + 20));
  if (!listed && options.length <= 4 && seg <= SEG_MAX)
    return <GameSeg {...rest} options={options} width={compact ? undefined : Math.max(width ?? (options.length > 2 ? 220 : 120), seg)} onChange={onChange} />;
  return <Select {...rest} options={options} width={compact ? undefined : dropWidth(options)} onChange={onChange} />;
}

const UNIT: Record<string, string> = {
  percent: '%',
  points: '%',
  degrees: '°',
  gigabytes: ' GB',
  get days() {
    return i18next.t('settings:controls.days');
  },
};
const scale = (row: SchemaRow | undefined) => (row?.format === 'percent' ? 100 : 1);
/** A slider row's value as it reads. */
const shown = (row: SchemaRow | undefined, v: unknown) => Number((Number(v) * scale(row)).toFixed(6));

export const valueText = (row: SchemaRow, v: SettingValue | undefined): string => `${shown(row, v)}${UNIT[row.format ?? ''] ?? ''}`;

interface RowProps {
  /** Absent while the schema is not read. */
  row: SchemaRow | undefined;
  value: SettingValue | undefined;
  label?: string;
  disabled?: boolean;
  disabledReason?: string | undefined;
  onChange: (v: SettingValue) => void | Promise<boolean>;
  /** A slider's values on the way to the one it changes to. */
  onDrag?: ((v: SettingValue) => void) | undefined;
}

/** A slider row's control: its range, step and unit from the schema; a typed value is kept as typed. */
function RowSlider({ row, value, label = row?.label ?? '', disabled, disabledReason, onChange, onDrag }: RowProps) {
  const stored = (n: number) => Number((n / scale(row)).toFixed(6));
  return (
    <SettleSlider
      label={label}
      value={shown(row, value ?? row?.default ?? row?.min ?? 0)}
      min={shown(row, row?.min ?? 0)}
      max={shown(row, row?.max ?? 1)}
      step={shown(row, row?.step ?? 1)}
      defaultValue={row?.default == null ? undefined : shown(row, row.default)}
      unit={UNIT[row?.format ?? '']}
      disabled={disabled}
      disabledReason={disabledReason}
      onSettle={(n) => onChange(stored(n))}
      onDrag={onDrag && ((n) => onDrag(stored(n)))}
    />
  );
}

/** The control of a schema row: a switch, a slider, or a choice. */
export function RowControl(props: RowProps & { row: SchemaRow }) {
  const { row, value, disabled, disabledReason, onChange } = props;
  if (row.kind === 'toggle') return <Switch label={row.label} checked={value === true} disabled={disabled} disabledReason={disabledReason} onChange={onChange} />;
  if (row.kind === 'slider') return <RowSlider {...props} />;
  return <Choice label={row.label} value={String(value)} options={optionsOf(row)} listed={row.kind === 'text'} disabled={disabled} disabledReason={disabledReason} onChange={onChange} />;
}

/** Control factories bound to the settings model; a row agentd has not answered for is read-only and reads「未读到」. */
export function useControls() {
  const { model, ro: groupRo, roReason, agentdOff, native, schema } = useSettings();
  const plugins = usePlugins();
  const compact = useCompact();
  const v = model.value;
  const unread = (id: string) => targetOf(id) != null && v(id) === undefined;
  const unreadWhy = (label: string) => (plugins.light_ai ? i18next.t('settings:controls.unreadTip', { label }) : pluginOffText('light_ai'));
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
    unread: unreadMark,
    toggle: (id: string, label = labelOf(id), dis?: boolean, reason?: string) =>
      unread(id) ? unreadMark(label) : (
        <Switch checked={v(id) === true} label={label} disabled={lock(id) || dis} disabledReason={why(id, reason)} onChange={(on) => model.set(id, on)} />
      ),
    /** A row whose options are fixed. */
    choice: (id: string, given?: Opt[], dis?: boolean, label = labelOf(id), width?: number, set?: (v: string) => void) =>
      unread(id) ? unreadMark(label) : (
        <Choice label={label} value={String(v(id) ?? '')} options={opts(id, given)} width={width} disabled={lock(id) || dis} disabledReason={why(id)} onChange={set ?? ((x) => model.set(id, x))} />
      ),
    /** A row whose options are listed at run time (models, devices, accounts). `fit`: as wide as its longest option. */
    select: (id: string, given: Opt[], dis?: boolean, label = labelOf(id), set?: (v: string) => void, fit?: boolean, reason?: string) => unread(id) ? unreadMark(label) : (
      <Select
        label={label}
        width={compact ? undefined : fit ? dropWidth(given) : DROP_W}
        value={String(v(id) ?? '')}
        options={given}
        disabled={lock(id) || dis}
        disabledReason={why(id, reason)}
        onChange={set ?? ((x) => model.set(id, x))}
      />
    ),
    text: (id: string, label: string, placeholder?: string, dis?: boolean, clean: (v: string) => string = (s) => s.trim()) => (
      <Field
        key={`${id}:${String(v(id) ?? '')}`}
        label={label}
        size="inline"
        placeholder={placeholder}
        defaultValue={String(v(id) ?? '')}
        disabled={lock(id) || dis}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onBlur={(e) => {
          const next = clean(e.currentTarget.value);
          e.currentTarget.value = next;
          if (next !== String(v(id) ?? '')) model.set(id, next);
        }}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
    ),
    /** A number in [min, max] written on blur or Enter, clamped; `nullable`: empty is null (不限). Text that is no number goes back to the saved value. `unread`: a row agentd has not answered for shows min. `set` in place of writing the row alone. */
    num: (id: string, { unread: marked, set, ...range }: { min: number; max: number; step?: number; nullable?: boolean; prefix?: string; unit?: string; format?: (n: number) => string; snap?: boolean; freeInput?: boolean; unread?: boolean; set?: (n: number | null) => void }, dis?: boolean, reason?: string) => {
      const x = v(id);
      return (
        <NumberField
          label={labelOf(id)}
          size="inline"
          value={typeof x === 'number' ? x : null}
          {...range}
          unread={marked && unread(id)}
          disabled={lock(id) || dis}
          disabledReason={why(id, reason)}
          onChange={set ?? ((n) => model.set(id, n))}
        />
      );
    },
    slider: (id: string, dis?: boolean, label = labelOf(id)) => (
      <RowSlider row={native?.rows[id] ?? schema?.[id]} value={v(id)} label={label} disabled={lock(id) || dis} disabledReason={why(id)} onChange={(n) => model.set(id, n)} />
    ),
  };
}
