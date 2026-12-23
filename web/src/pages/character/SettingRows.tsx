import { Fragment, useContext, type ReactNode } from 'react';
import { shellReason } from '../../domain/errorText';
import { useTranslation } from 'react-i18next';
import type { SettingValue } from '../../bridge';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import type { Toast } from '../../shell/feedback';
import { Btn, DevMark, Fold, OrbitPad, Pill, Select, SRow, Switch, type OrbitAxis } from '../../ui';
import type { Native, SchemaRow } from '../settings/native';
import { SettingsCtx } from '../settings/ctx';
import { DEV_ROWS, rowOf, useRowShown } from '../settings/registry';
import { SavedMark } from '../settings/SetRow';
import { SetSection } from '../settings/SetSection';
import { CHAR_SECTIONS, CUSTOM_ROWS, DROPDOWN_ROWS, LOOK_SECTIONS, MORE_ROWS, PADS, type Pad, OFF_WHEN, rowDesc, rowTip, SHOWN_WHEN, TOUCH_PAIR, type CharTab } from './sections';
import { dropWidth, gameControl, valueText } from './settings';
import rowStyles from '../settings/rows.module.css';
import styles from './SettingRows.module.css';

interface SettingRowsProps {
  n: Native;
  tab: CharTab;
  /** Resolves false when the save failed. */
  set: (id: string, v: SettingValue) => Promise<boolean>;
  /** Several values of the row `id`. */
  setMany: (id: string, changes: Record<string, SettingValue>, label: string) => Promise<boolean>;
  pending: Set<string>;
  offline: boolean;
  toast: Toast;
  lead?: ReactNode;
  load?: ReactNode;
}

const visible = (n: Native, id: string) =>
  n.rows[id] != null && (SHOWN_WHEN[id]?.(n.saved) ?? true);

function onOff(r: SchemaRow): { on: string; off: string } | null {
  const options = r.options ?? [];
  const off = options.find((o) => o.value === 'off');
  const on = options.find((o) => o !== off);
  return options.length === 2 && off && on ? { on: on.value, off: off.value } : null;
}

function asSwitch(r: SchemaRow, sw: { on: string; off: string }): SchemaRow {
  return { ...r, kind: 'toggle', default: r.default === sw.on };
}

export function tabRows(n: Native, tab: CharTab): string[] {
  return CHAR_SECTIONS.filter((s) => s.tab === tab).flatMap((s) => s.rows.filter((id) => visible(n, id)));
}

export const isChanged = (n: Native, id: string) => n.saved[id] !== n.rows[id]?.default;

const axisOf = (r: SchemaRow, v: SettingValue | undefined, label: string): OrbitAxis =>
  ({ label, value: Number(v ?? r.default), min: r.min!, max: r.max!, step: r.step!, defaultValue: Number(r.default), format: (x) => valueText(r, x) });

export function SettingRows({ n, tab, set, setMany, pending, offline, toast, lead, load }: SettingRowsProps) {
  const { t } = useTranslation('character');
  const hl = useContext(SettingsCtx)?.hl;
  const shown = useRowShown();
  const row = (id: string) => {
    const sw = onOff(n.rows[id]!);
    const r = sw ? asSwitch(n.rows[id]!, sw) : n.rows[id]!;
    const value = sw ? n.saved[id] === sw.on : n.saved[id];
    const when = sw ? n.rows[id]!.options?.find((o) => o.value === sw.on)?.label : undefined;
    const save = (v: SettingValue) => set(id, sw ? (v === true ? sw.on : sw.off) : v);
    const by = OFF_WHEN[id]?.(n.saved) ?? false;
    const held = by !== false;
    const restarts = r.restart === 'avatar';
    const waits = restarts && pending.has(id);
    const tip = [rowTip(id), restarts ? i18next.t('ui:effectTag.character.title') : undefined].filter(Boolean).join(' │ ');
    const impact = CUSTOM_ROWS.rows[id];
    const cost = impact && t(`renderLoad.impact.${impact}`);
    return (
      <div key={id} className={styles.item}>
        <SRow
          id={id}
          title={r.label}
          tip={tip || undefined}
          className={hl === id ? rowStyles.hl : undefined}
          disabled={held}
          disabledReason={typeof by === 'string' ? t('rows.offWhy', { name: n.rows[by]!.label }) : undefined}
          data-row={id}
          data-nav-target={`set-${id}`}
          marks={
            <>
              {waits && (
                <span className={styles.marks}>
                  <span className={styles.waits} data-stub="EffectTag" title={i18next.t('ui:effectTag.character.pendingTitle')}>
                    <span aria-hidden="true">⟳</span>
                    {i18next.t('ui:effectTag.character.name')}
                    <span className={styles.waitsNote}>│ {i18next.t('ui:effectTag.pending')}</span>
                  </span>
                </span>
              )}
              {DEV_ROWS.has(id) && <DevMark />}
              <SavedMark id={id} />
            </>
          }
          desc={n.statuses[id] ?? rowDesc(id) ?? when}
          control={
            <>
              {cost && <Pill title={t('renderLoad.impactTip', { what: cost })}>{cost}</Pill>}
              {DROPDOWN_ROWS.has(id) ? (
                <Select label={r.label} value={String(value)} options={r.options ?? []} width={dropWidth(r.options ?? [])} disabled={held} onChange={save} />
              ) : (
                gameControl(r, value, held, save)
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
        marks={<SavedMark id={p.yaw} />}
        data-row={p.yaw}
        data-nav-target={`set-${p.yaw}`}
        desc={t(`rows.${p.text}.desc`)}
        control={
          <OrbitPad
            label={title}
            x={axisOf(yaw, n.saved[p.yaw], t(`rows.${p.text}.yaw`))}
            y={axisOf(pitch, n.saved[p.pitch], t(`rows.${p.text}.pitch`))}
            onChange={(x, y) => setMany(p.yaw, { [p.yaw]: x, [p.pitch]: y }, title)}
          />
        }
      >
        {sub && (
          <div id={`set-${sub.id}`} className={styles.sub} data-row={sub.id}>
            <span className={styles.subLabel}>{sub.label}</span>
            <SavedMark id={sub.id} />
            {gameControl(sub, n.saved[sub.id], false, (v) => set(sub.id, v))}
          </div>
        )}
      </SRow>
    );
  };

  const touch = () => {
    const ids = [TOUCH_PAIR.regions, TOUCH_PAIR.pat];
    const title = t('rows.touch.title');
    const write = (on: boolean) => setMany(TOUCH_PAIR.regions, Object.fromEntries(ids.map((id) => [id, on])), title);
    return (
      <SRow
        key="touch"
        id={TOUCH_PAIR.regions}
        title={title}
        className={hl && rowOf(hl) === TOUCH_PAIR.regions ? rowStyles.hl : undefined}
        marks={<SavedMark id={TOUCH_PAIR.regions} />}
        data-row={TOUCH_PAIR.regions}
        data-nav-target={`set-${TOUCH_PAIR.regions}`}
        desc={t('rows.touch.desc')}
        control={<Switch checked={ids.some((id) => n.saved[id] === true)} label={title} onChange={(on) => void write(on)} />}
      />
    );
  };

  const adjustCamera = () =>
    getBridge().app.action('adjust_camera').catch((e: unknown) => toast(t('scene.failed', { what: t('rows.adjustView'), reason: shellReason(e) }), { severity: 'danger' }));

  const section = (key: string, title: string, all: string[], first?: ReactNode) => {
    const ids = all.filter(shown);
    const camera = key === 'render/camera';
    if (ids.length === 0 && !first && !camera) return null;
    const pads = PADS.filter((p) => ids.includes(p.yaw) && ids.includes(p.pitch));
    const inPad = new Set(pads.flatMap((p) => [p.pitch, p.sub ?? '']));
    const pair = ids.includes(TOUCH_PAIR.regions) && ids.includes(TOUCH_PAIR.pat);
    const draw = (list: string[]) =>
      list.map((id) =>
        pads.some((p) => p.yaw === id) ? pad(pads.find((p) => p.yaw === id)!, ids) : inPad.has(id) ? null
          : pair && id === TOUCH_PAIR.regions ? touch() : pair && id === TOUCH_PAIR.pat ? null
          : id === CUSTOM_ROWS.tier && load ? [row(id), <Fragment key="load">{load}</Fragment>] : row(id),
      );
    const customRows = key === CUSTOM_ROWS.section ? ids.filter((id) => id in CUSTOM_ROWS.rows) : [];
    const more = ids.filter((id) => MORE_ROWS.has(id));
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
        {draw(ids.filter((id) => !customRows.includes(id) && !more.includes(id)))}
        {more.length > 0 && (
          <Fold label={i18next.t('common:actions.more')} summary={more.map((id) => n.rows[id]!.label).join(' │ ')} autoOpen={hl != null && more.includes(hl)}>
            {draw(more)}
          </Fold>
        )}
        {customRows.length > 0 && <h4 className={styles.lookHead}>{i18next.t('settingsItems:options.render_quality.custom')}</h4>}
        {draw(customRows)}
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
    </>
  );
}
