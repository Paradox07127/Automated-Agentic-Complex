// The settings page's 行为 or 画面 group: its sections from sections.ts, then 「其他」 for unplaced @character rows; each section the settings page's SetSection, each row the shared SRow.
import { useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingValue } from '../../bridge';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { Btn, DevMark, EffectTag, IconBtn, OrbitPad, Select, SRow, Switch, type OrbitAxis } from '../../ui';
import type { Native, SchemaRow } from '../settings/native';
import { SettingsCtx } from '../settings/ctx';
import { DEV_ROWS, useRowShown } from '../settings/registry';
import { SetSection } from '../settings/SetSection';
import { shellFailure } from './labels';
import { CHAR_SECTIONS, DROPDOWN_ROWS, HIDDEN_ROWS, LIGHT_PAD, OFF_WHEN, otherTitle, placedTab, rowDesc, rowTip, SHOWN_WHEN, SWITCH_ROWS, tabOf,
  TOUCH_PAIR, type CharTab } from './sections';
import { gameControl, valueText } from './settings';
import rowStyles from '../settings/rows.module.css';
import styles from './SettingRows.module.css';

export interface SettingRowsProps {
  n: Native;
  tab: CharTab;
  /** Resolves false when the save failed. */
  set: (id: string, v: SettingValue, quiet?: boolean) => Promise<boolean>;
  /** Several rows in one save (主光方向's two values), named `label` in a failure. */
  setMany: (changes: Record<string, SettingValue>, label: string) => Promise<boolean>;
  pending: Set<string>;
  /** Per row: why its last mid-drag save failed. */
  failed: Readonly<Record<string, string>>;
  offline: boolean;
  /** Reports 调整镜头's refusal. */
  toast: Toast;
  /** Drawn first in the tab's first section: 画面's 角色大小. */
  lead?: ReactNode;
}

const visible = (n: Native, id: string) =>
  n.rows[id]?.group === '@character' && !HIDDEN_ROWS.has(id) && (SHOWN_WHEN[id]?.(n.saved) ?? true);

/** A two-option row that is 关闭 or on: drawn as a switch, on = the other option. Two modes (原地 / 全屏居中) stay segments. */
function onOff(r: SchemaRow): { on: string; off: string } | null {
  const options = r.options ?? [];
  // The shell labels the options from settingsItems in the display language.
  const off = options.find((o) => o.value === 'off' && o.label === i18next.t('settingsItems:options.render_dof.off'));
  const on = options.find((o) => o !== off);
  return options.length === 2 && off && on ? { on: on.value, off: off.value } : null;
}

/** A row as the switch it is drawn as; a SWITCH_ROWS row is titled by its `on` option's label. */
function asSwitch(r: SchemaRow, sw: { on: string; off: string }, titled: boolean): SchemaRow {
  const { options, ...rest } = r;
  const label = titled ? (options?.find((o) => o.value === sw.on)?.label ?? r.label) : r.label;
  return { ...rest, kind: 'toggle', label, default: r.default === sw.on };
}

const others = (n: Native, tab: CharTab) =>
  Object.values(n.rows)
    .map((r) => r.id)
    .filter((id) => visible(n, id) && placedTab(id) === null && tabOf(id) === tab);

/** Every row SettingRows draws on this page. */
export function tabRows(n: Native, tab: CharTab): string[] {
  return [...CHAR_SECTIONS.filter((s) => s.tab === tab).flatMap((s) => s.rows.filter((id) => visible(n, id))), ...others(n, tab)];
}

export const isChanged = (n: Native, id: string) => n.saved[id] !== n.rows[id]?.default;

/** A row as a direction ball axis: a slider row takes any value in its range, an option row with numeric values only its options. */
function axisOf(r: SchemaRow, v: SettingValue | undefined, label: string): OrbitAxis {
  const value = Number(v ?? r.default);
  if (r.kind === 'slider') return { label, value, min: r.min ?? 0, max: r.max ?? 1, step: r.step ?? 0.01, defaultValue: Number(r.default), format: (x) => valueText(r, x) };
  const stops = (r.options ?? []).map((o) => Number(o.value)).sort((a, b) => a - b);
  return { label, value, min: stops[0] ?? 0, max: stops.at(-1) ?? 0, stops, defaultValue: Number(r.default), format: (x) => valueText(r, savedOf(r, x)) };
}

/** What a row saves for an axis value: the option whose value it is, or the number. */
const savedOf = (r: SchemaRow, x: number): SettingValue => (r.kind === 'slider' ? x : (r.options?.find((o) => Number(o.value) === x)?.value ?? String(x)));

export function SettingRows({ n, tab, set, setMany, pending, failed, offline, toast, lead }: SettingRowsProps) {
  // The row a settings search or link landed on flashes, as on the page's other groups.
  const { t } = useTranslation('character');
  const hl = useContext(SettingsCtx)?.hl;
  // A developer row shows in 开发者模式, or when a link lands on it.
  const shown = useRowShown();
  const row = (id: string) => {
    const sw = SWITCH_ROWS[id] ?? onOff(n.rows[id]!);
    const r = sw ? asSwitch(n.rows[id]!, sw, id in SWITCH_ROWS) : n.rows[id]!;
    const value = sw ? n.saved[id] === sw.on : n.saved[id];
    // A 关闭 / on row drawn as a switch keeps its on option's label (总览任务进行时) as the row's line.
    const when = sw && !(id in SWITCH_ROWS) ? n.rows[id]!.options?.find((o) => o.value === sw.on)?.label : undefined;
    const save = (v: SettingValue, quiet?: boolean) => set(id, sw ? (v === true ? sw.on : sw.off) : v, quiet);
    const changed = isChanged(n, id);
    const held = OFF_WHEN[id]?.(n.saved) ?? false;
    const off = held;
    const restarts = r.restart === 'avatar';
    const waits = restarts && pending.has(id);
    const tip = [rowTip(id), restarts ? i18next.t('ui:effectTag.character.title') : undefined].filter(Boolean).join(' │ ');
    return (
      <div key={id} title={changed ? rowDesc(id) : undefined}>
        <SRow
          id={id}
          title={r.label}
          tip={tip || undefined}
          className={hl === id ? rowStyles.hl : undefined}
          disabled={held}
          data-changed={changed || undefined}
          data-row={id}
          data-nav-target={`set-${id}`}
          marks={
            <>
              {waits && (
                <span className={styles.marks}>
                  <EffectTag target="character" pending />
                </span>
              )}
              {DEV_ROWS.has(id) && <DevMark />}
            </>
          }
          desc={failed[id] ?? n.statuses[id] ?? (changed ? t('rows.default', { value: valueText(r, r.default) }) : (rowDesc(id) ?? when))}
          descTone={failed[id] ? 'bad' : undefined}
          modified={changed}
          control={
            <>
              {changed && <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: r.label })} disabled={off} onClick={() => set(id, n.rows[id]!.default)} />}
              {DROPDOWN_ROWS.has(id) ? (
                <Select label={r.label} value={String(value)} options={r.options ?? []} disabled={off} onChange={save} />
              ) : (
                gameControl(r, value, off, save)
              )}
            </>
          }
        />
      </div>
    );
  };

  const pad = () => {
    const yaw = n.rows[LIGHT_PAD.yaw]!;
    const pitch = n.rows[LIGHT_PAD.pitch]!;
    const changed = isChanged(n, LIGHT_PAD.yaw) || isChanged(n, LIGHT_PAD.pitch);
    return (
      <SRow
        key="pad"
        id={LIGHT_PAD.yaw}
        title={t('rows.light.title')}
        className={hl === LIGHT_PAD.yaw || hl === LIGHT_PAD.pitch ? rowStyles.hl : undefined}
        data-changed={changed || undefined}
        data-pad=""
        data-row={LIGHT_PAD.yaw}
        data-nav-target={`set-${LIGHT_PAD.yaw}`}
        desc={changed ? t('rows.light.default', { value: valueText(yaw, yaw.default) }) : t('rows.light.desc')}
        modified={changed}
        control={
          <>
            {changed && (
              <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: t('rows.light.title') })} onClick={() => setMany({ [LIGHT_PAD.yaw]: yaw.default, [LIGHT_PAD.pitch]: pitch.default }, t('rows.light.title'))} />
            )}
            <OrbitPad
              label={t('rows.light.title')}
              x={axisOf(yaw, n.saved[LIGHT_PAD.yaw], t('rows.light.yaw'))}
              y={axisOf(pitch, n.saved[LIGHT_PAD.pitch], t('rows.light.pitch'))}
              onChange={(x, y) => setMany({ [LIGHT_PAD.yaw]: savedOf(yaw, x), [LIGHT_PAD.pitch]: savedOf(pitch, y) }, t('rows.light.title'))}
            />
          </>
        }
      />
    );
  };

  const touch = () => {
    const ids = [TOUCH_PAIR.regions, TOUCH_PAIR.pat];
    const title = t('rows.touch.title');
    const changed = ids.some((id) => isChanged(n, id));
    const write = (on: boolean) => setMany(Object.fromEntries(ids.map((id) => [id, on])), title);
    return (
      <SRow
        key="touch"
        id={TOUCH_PAIR.regions}
        title={title}
        className={hl === TOUCH_PAIR.regions || hl === TOUCH_PAIR.pat ? rowStyles.hl : undefined}
        data-changed={changed || undefined}
        data-row={TOUCH_PAIR.regions}
        data-nav-target={`set-${TOUCH_PAIR.regions}`}
        desc={t('rows.touch.desc')}
        modified={changed}
        control={
          <>
            {changed && (
              <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: title })} onClick={() => setMany(Object.fromEntries(ids.map((id) => [id, n.rows[id]!.default as SettingValue])), title)} />
            )}
            <Switch checked={ids.some((id) => n.saved[id] === true)} label={title} onChange={(on) => void write(on)} />
          </>
        }
      />
    );
  };

  const adjustCamera = () =>
    getBridge().app.action('adjust_camera').catch((e: unknown) => toast(t('scene.failed', { what: t('rows.adjustView'), reason: shellFailure(e) }), { severity: 'danger' }));

  const section = (key: string, title: string, all: string[], first?: ReactNode) => {
    const ids = all.filter(shown);
    // 调整镜头 is the camera's one control outside 开发者模式: its ↺ puts back the values the hidden sliders hold.
    const camera = key === 'render/camera';
    const held = camera ? all.filter((id) => !shown(id) && isChanged(n, id)) : [];
    if (ids.length === 0 && !first && !camera) return null;
    const both = ids.includes(LIGHT_PAD.yaw) && ids.includes(LIGHT_PAD.pitch);
    const pair = ids.includes(TOUCH_PAIR.regions) && ids.includes(TOUCH_PAIR.pat);
    return (
      <SetSection
        key={key}
        title={title}
        right={
          camera && (
            <>
              {held.length > 0 && (
                <IconBtn icon="refresh" size="sm" label={t('rows.reset', { label: title })} onClick={() => setMany(Object.fromEntries(held.map((id) => [id, n.rows[id]!.default as SettingValue])), title)} />
              )}
              <Btn size="sm" disabled={offline} onClick={adjustCamera}>
                {t('rows.adjustView')}
              </Btn>
            </>
          )
        }
      >
        {first}
        {ids.map((id) =>
          both && id === LIGHT_PAD.yaw ? pad() : both && id === LIGHT_PAD.pitch ? null : pair && id === TOUCH_PAIR.regions ? touch() : pair && id === TOUCH_PAIR.pat ? null : row(id),
        )}
      </SetSection>
    );
  };

  return (
    <>
      {CHAR_SECTIONS.filter((s) => s.tab === tab).map((s, i) => section(s.id, s.title(), s.rows.filter((id) => visible(n, id)), i === 0 ? lead : undefined))}
      {section('other', otherTitle(), others(n, tab))}
    </>
  );
}
