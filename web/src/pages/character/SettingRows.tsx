// The settings page's 行为 or 画面 group: its sections from sections.ts, then 「其他」 for unplaced @character rows; each section the settings page's SetSection, each row the shared SRow.
import { Fragment, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingValue } from '../../bridge';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { Btn, DevMark, EffectTag, Fold, OrbitPad, Pill, Select, SRow, Switch, type OrbitAxis } from '../../ui';
import type { Native, SchemaRow } from '../settings/native';
import { SettingsCtx } from '../settings/ctx';
import { DEV_ROWS, rowOf, useRowShown } from '../settings/registry';
import { SetSection } from '../settings/SetSection';
import { shellFailure } from './labels';
import { CHAR_SECTIONS, CUSTOM_FOLD, DROPDOWN_ROWS, HIDDEN_ROWS, LOOK_SECTIONS, MORE_FOLD, PADS, type Pad, OFF_WHEN, otherTitle, placedTab, rowDesc, rowTip, SHOWN_WHEN, SWITCH_ROWS,
  tabOf, TOUCH_PAIR, type CharTab } from './sections';
import { gameControl, valueText } from './settings';
import rowStyles from '../settings/rows.module.css';
import styles from './SettingRows.module.css';

export interface SettingRowsProps {
  n: Native;
  tab: CharTab;
  /** Resolves false when the save failed. */
  set: (id: string, v: SettingValue) => Promise<boolean>;
  /** Several rows in one save (主光方向's two values), named `label` in a failure. */
  setMany: (changes: Record<string, SettingValue>, label: string) => Promise<boolean>;
  pending: Set<string>;
  offline: boolean;
  /** Reports 调整镜头's refusal. */
  toast: Toast;
  /** Drawn first in the tab's first section: 画面's 角色大小. */
  lead?: ReactNode;
  /** Drawn right after the 自定义 fold's tier row: 画面's live load. */
  load?: ReactNode;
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

export function SettingRows({ n, tab, set, setMany, pending, offline, toast, lead, load }: SettingRowsProps) {
  // The row a settings search or link landed on flashes, as on the page's other groups.
  const { t } = useTranslation('character');
  const hl = useContext(SettingsCtx)?.hl;
  // A developer row shows in 开发者模式, or when a link lands on it.
  const shown = useRowShown();
  const scenePicker = (mode: SchemaRow) => {
    const scenes = n.rows['scn.id']?.options ?? [];
    const choices = [...(mode.options ?? []).filter((o) => o.value !== 'box'),
      ...scenes.map((s) => ({ ...s, value: 'box/' + s.value }))];
    const selected = n.saved['scn.mode'] === 'box' ? 'box/' + (n.saved['scn.id'] || scenes[0]?.value || '') : String(n.saved['scn.mode']);
    const unavailable = !choices.some((o) => o.value === selected);
    const small = n.saved['beh.range'] === 'window';
    const choose = (v: string) => {
      const box = v.startsWith('box/');
      return setMany({ 'scn.mode': box ? 'box' : v, 'scn.id': box ? v.slice(4) : '' }, mode.label);
    };
    return (
      <SRow key={mode.id} id={mode.id} title={mode.label} data-row={mode.id} data-nav-target={'set-' + mode.id}
        className={hl === mode.id ? rowStyles.hl : undefined}
        desc={unavailable ? i18next.t('settingsItems:messages.sceneMissing') : small ? t('scene.requiresFull')
          : selected.startsWith('box/studio:') ? t('scene.interact') : t('scene.background')}
        descTone={unavailable ? 'bad' : undefined}
        marks={pending.has(mode.id) && <EffectTag target="character" pending />}
        control={<Select label={mode.label} value={unavailable ? '—' : selected} options={choices} disabled={small} onChange={choose} />} />
    );
  };
  const row = (id: string) => {
    if (id === 'scn.mode' && (n.rows['scn.id']?.options?.length || n.saved[id] === 'box' || !n.rows[id]?.options?.some((o) => o.value === 'stage'))) {
      return scenePicker(n.rows[id]!);
    }
    const sw = SWITCH_ROWS[id] ?? onOff(n.rows[id]!);
    const r = sw ? asSwitch(n.rows[id]!, sw, id in SWITCH_ROWS) : n.rows[id]!;
    const value = sw ? n.saved[id] === sw.on : n.saved[id];
    // A 关闭 / on row drawn as a switch keeps its on option's label (总览任务进行时) as the row's line.
    const when = sw && !(id in SWITCH_ROWS) ? n.rows[id]!.options?.find((o) => o.value === sw.on)?.label : undefined;
    const save = (v: SettingValue) => set(id, sw ? (v === true ? sw.on : sw.off) : v);
    const held = OFF_WHEN[id]?.(n.saved) ?? false;
    const off = held;
    const restarts = r.restart === 'avatar';
    const waits = restarts && pending.has(id);
    const tip = [rowTip(id), restarts ? i18next.t('ui:effectTag.character.title') : undefined].filter(Boolean).join(' │ ');
    const impact = CUSTOM_FOLD.rows[id];
    const cost = impact && t(`renderLoad.impact.${impact}`);
    return (
      <div key={id} className={styles.item}>
        <SRow
          id={id}
          title={r.label}
          tip={tip || undefined}
          className={hl === id ? rowStyles.hl : undefined}
          disabled={held}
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
          desc={n.statuses[id] ?? rowDesc(id) ?? when}
          control={
            <>
              {cost && <Pill title={t('renderLoad.impactTip', { what: cost })}>{cost}</Pill>}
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

  const pad = (p: Pad, ids: string[]) => {
    const yaw = n.rows[p.yaw]!;
    const pitch = n.rows[p.pitch]!;
    const sub = p.sub && ids.includes(p.sub) ? n.rows[p.sub]! : null;
    const title = t(`rows.${p.text}.title`);
    return (
      <SRow
        key={p.yaw}
        id={p.yaw}
        title={title}
        className={hl && (rowOf(hl) === p.yaw || hl === p.sub) ? rowStyles.hl : undefined}
        data-pad=""
        data-row={p.yaw}
        data-nav-target={`set-${p.yaw}`}
        desc={t(`rows.${p.text}.desc`)}
        control={
          <OrbitPad
            label={title}
            x={axisOf(yaw, n.saved[p.yaw], t(`rows.${p.text}.yaw`))}
            y={axisOf(pitch, n.saved[p.pitch], t(`rows.${p.text}.pitch`))}
            onChange={(x, y) => setMany({ [p.yaw]: savedOf(yaw, x), [p.pitch]: savedOf(pitch, y) }, title)}
          />
        }
      >
        {sub && (
          <div id={`set-${sub.id}`} className={styles.sub} data-row={sub.id}>
            <span className={styles.subLabel}>{sub.label}</span>
            {gameControl(sub, n.saved[sub.id], false, (v) => set(sub.id, v))}
          </div>
        )}
      </SRow>
    );
  };

  const touch = () => {
    const ids = [TOUCH_PAIR.regions, TOUCH_PAIR.pat];
    const title = t('rows.touch.title');
    const write = (on: boolean) => setMany(Object.fromEntries(ids.map((id) => [id, on])), title);
    return (
      <SRow
        key="touch"
        id={TOUCH_PAIR.regions}
        title={title}
        className={hl && rowOf(hl) === TOUCH_PAIR.regions ? rowStyles.hl : undefined}
        data-row={TOUCH_PAIR.regions}
        data-nav-target={`set-${TOUCH_PAIR.regions}`}
        desc={t('rows.touch.desc')}
        control={<Switch checked={ids.some((id) => n.saved[id] === true)} label={title} onChange={(on) => void write(on)} />}
      />
    );
  };

  const adjustCamera = () =>
    getBridge().app.action('adjust_camera').catch((e: unknown) => toast(t('scene.failed', { what: t('rows.adjustView'), reason: shellFailure(e) }), { severity: 'danger' }));

  const section = (key: string, title: string, all: string[], first?: ReactNode) => {
    const ids = all.filter(shown);
    const camera = key === 'render/camera';
    if (ids.length === 0 && !first && !camera) return null;
    // A ball takes the place of its yaw row, and its pitch and sub rows are not drawn apart, while both its axes show.
    const pads = PADS.filter((p) => ids.includes(p.yaw) && ids.includes(p.pitch));
    const inPad = new Set(pads.flatMap((p) => [p.pitch, p.sub ?? '']));
    const pair = ids.includes(TOUCH_PAIR.regions) && ids.includes(TOUCH_PAIR.pat);
    const draw = (list: string[]) =>
      list.map((id) =>
        pads.some((p) => p.yaw === id) ? pad(pads.find((p) => p.yaw === id)!, ids) : inPad.has(id) ? null
          : pair && id === TOUCH_PAIR.regions ? touch() : pair && id === TOUCH_PAIR.pat ? null
          : id === CUSTOM_FOLD.tier && load ? [row(id), <Fragment key="load">{load}</Fragment>] : row(id),
      );
    const folded = key === CUSTOM_FOLD.section ? ids.filter((id) => id in CUSTOM_FOLD.rows) : [];
    const more = key === MORE_FOLD.section ? ids.filter((id) => MORE_FOLD.rows.includes(id)) : [];
    const tier = n.rows[CUSTOM_FOLD.tier];
    const custom = n.saved[CUSTOM_FOLD.tier] === 'custom';
    return (
      <SetSection
        key={key}
        title={title}
        right={
          camera && (
            <Btn size="sm" disabled={offline} onClick={adjustCamera}>
              {t('rows.adjustView')}
            </Btn>
          )
        }
      >
        {first}
        {draw(ids.filter((id) => !folded.includes(id) && !more.includes(id)))}
        {folded.length > 0 && (
          <Fold
            label={i18next.t('settingsItems:options.render_quality.custom')}
            right={!custom && tier ? valueText(tier, n.saved[CUSTOM_FOLD.tier]) : undefined}
            defaultOpen
            autoOpen={custom || (hl != null && folded.includes(hl))}
          >
            {draw(folded)}
          </Fold>
        )}
        {more.length > 0 && (
          <Fold label={t('scene.more')} autoOpen={hl != null && more.includes(hl)}>
            {draw(more)}
          </Fold>
        )}
      </SetSection>
    );
  };

  const sections = CHAR_SECTIONS.filter((s) => s.tab === tab).map((s, i) => ({ s, el: section(s.id, s.title(), s.rows.filter((id) => visible(n, id)), i === 0 ? lead : undefined) }));
  const look = sections.filter(({ s, el }) => LOOK_SECTIONS.has(s.id) && el);
  const lookTitle = i18next.t('settings:sections.appearance');
  return (
    <>
      {sections.filter(({ s }) => !LOOK_SECTIONS.has(s.id)).map(({ el }) => el)}
      {look.length > 0 && (
        <div role="group" aria-label={lookTitle} className={styles.look}>
          <h3 className={styles.lookHead}>{lookTitle}</h3>
          {look.map(({ el }) => el)}
        </div>
      )}
      {section('other', otherTitle(), others(n, tab))}
    </>
  );
}
