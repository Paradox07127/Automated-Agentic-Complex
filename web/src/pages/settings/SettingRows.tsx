import { useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PICTURE_FILE, type PhotoFilter } from '../../../../protocol/ui-bridge/desktop.mts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import type { SettingValue } from '../../bridge';
import { capHideText } from '../../bridge/platformText';
import i18next from '../../i18n';
import { Btn, DevMark, Fold, OrbitPad, Pill, SRow, type OrbitAxis } from '../../ui';
import type { Native, SchemaRow } from './native';
import { SettingsCtx } from './ctx';
import { SoundOutputRow } from './groups/Speak';
import { DEV_ROWS, rowOf, useRowShown } from './registry';
import { SavedMark } from './SetRow';
import { SetSection } from './SetSection';
import { CHAR_SECTIONS, CUSTOM_ROWS, MORE_ROWS, NOT_PLAIN, OFF_WHEN, PADS, type Pad, PICTURE_ROWS, rowDesc, rowTip, SHOWN_WHEN, type CharTab } from './sections';
import { RowControl, valueText } from './controls';
import rowStyles from './rows.module.css';
import styles from './SettingRows.module.css';

interface SettingRowsProps {
  n: Native;
  tab: CharTab;
  /** Resolves false when the save failed. */
  set: (id: string, v: SettingValue) => void | Promise<boolean>;
  /** Several values of the row `id`. */
  setMany: (id: string, changes: Record<string, SettingValue>, label: string) => Promise<boolean>;
  pending: ReadonlySet<string>;
  lead?: ReactNode;
  /** She shows a model drawn with the app's own shaders (`drawnPlain`). */
  plain?: boolean;
  /** Puts these rows back to the game's look. */
  toGame?: (ids: string[]) => void;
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

/** The photo filters the app has; undefined until they are read, null in an app without the game's art. */
function usePhotoFilters(): PhotoFilter[] | null | undefined {
  const [filters, setFilters] = useState<PhotoFilter[] | null>();
  useEffect(() => {
    let live = true;
    const read = document.documentElement.dataset.kit === undefined ? Promise.resolve(null)
      : fetch(`/game-ui/${PICTURE_FILE}`).then((r) => (r.ok ? r.json() as Promise<{ filters: PhotoFilter[] }> : null));
    void read.then((file) => live && setFilters(file?.filters ?? null));
    return () => { live = false; };
  }, []);
  return filters;
}

export function tabRows(n: Native, tab: CharTab): string[] {
  return CHAR_SECTIONS.filter((s) => s.tab === tab).flatMap((s) => s.rows.filter((id) => visible(n, id)));
}

export const isChanged = (n: Native, id: string) => n.saved[id] !== n.rows[id]?.default;

const axisOf = (r: SchemaRow, v: SettingValue | undefined, label: string): OrbitAxis =>
  ({ label, value: Number(v ?? r.default), min: r.min!, max: r.max!, step: r.step!, defaultValue: Number(r.default), format: (x) => valueText(r, x) });

export function SettingRows({ n, tab, set, setMany, pending, lead, plain = false, toGame }: SettingRowsProps) {
  const { t, i18n } = useTranslation('character');
  const filters = usePhotoFilters();
  // Without the art the page's light stays, whatever is saved.
  const drawn = filters === null || plain ? { ...n.saved, 'rnd.outfield': false } : n.saved;
  const hl = useContext(SettingsCtx)?.hl;
  const shown = useRowShown();
  const row = (id: string) => {
    if (id === 'soundOutput') return <SoundOutputRow key={id} />;
    const sw = onOff(n.rows[id]!);
    const r = sw ? asSwitch(n.rows[id]!, sw)
      : id === 'rnd.filter' ? { ...n.rows[id]!, options: [{ value: '', label: t('rows.noFilter') }, ...(filters ?? []).map((f) => ({ value: f.id, label: f.name[i18n.language as UiLanguage] }))] }
      : n.rows[id]!;
    const value = sw ? n.saved[id] === sw.on : id === 'rnd.filter' && !filters ? '' : n.saved[id];
    const when = sw ? n.rows[id]!.options?.find((o) => o.value === sw.on)?.label : undefined;
    const save = (v: SettingValue) => set(id, sw ? (v === true ? sw.on : sw.off) : v);
    const none = plain && NOT_PLAIN.has(id);
    const artless = PICTURE_ROWS.has(id) && !filters;
    const by = OFF_WHEN[id]?.(drawn) ?? false;
    const held = none || artless || by !== false;
    const why = none ? t('rows.offPlain') : artless ? filters === null ? t('rows.offArt') : undefined : typeof by !== 'string' ? undefined
      : n.saved[by] === false ? t('rows.offWhy', { name: n.rows[by]!.label })
      : n.saved[by] === true ? t('rows.offWhile', { name: n.rows[by]!.label })
      : t('rows.offWith', { name: n.rows[by]!.label, value: n.rows[by]!.options?.find((o) => o.value === n.saved[by])?.label ?? valueText(n.rows[by]!, n.saved[by]) });
    const restarts = r.restart === 'avatar';
    const waits = restarts && pending.has(id);
    const tip = [id === 'capHide' ? capHideText(String(n.saved.hk_hide ?? n.rows.hk_hide?.default ?? '')) : rowTip(id), restarts ? i18next.t('ui:effectTag.character.title') : undefined].filter(Boolean).join(' │ ');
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
          disabledReason={why}
          data-row={id}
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
              <RowControl row={r} value={value} disabled={held} onChange={save} />
            </>
          }
        />
      </div>
    );
  };

  const pad = (p: Pad) => {
    const yaw = n.rows[p.yaw]!;
    const pitch = n.rows[p.pitch]!;
    const title = t(`rows.${p.text}.title`);
    return (
      <SRow
        key={p.yaw}
        id={p.yaw}
        title={title}
        className={hl && rowOf(hl) === p.yaw ? rowStyles.hl : undefined}
        data-pad=""
        marks={<SavedMark id={p.yaw} />}
        data-row={p.yaw}
        desc={t(`rows.${p.text}.desc`)}
        control={
          <OrbitPad
            label={title}
            x={axisOf(yaw, n.saved[p.yaw], t(`rows.${p.text}.yaw`))}
            y={axisOf(pitch, n.saved[p.pitch], t(`rows.${p.text}.pitch`))}
            onChange={(x, y) => setMany(p.yaw, { [p.yaw]: x, [p.pitch]: y }, title)}
          />
        }
      />
    );
  };

  const section = (key: string, title: string, all: string[], first?: ReactNode) => {
    const ids = all.filter(shown);
    if (ids.length === 0 && !first) return null;
    const pads = PADS.filter((p) => ids.includes(p.yaw) && ids.includes(p.pitch));
    const inPad = new Set(pads.map((p) => p.pitch));
    const draw = (list: string[]) =>
      list.map((id) =>
        pads.some((p) => p.yaw === id) ? pad(pads.find((p) => p.yaw === id)!) : inPad.has(id) ? null : row(id),
      );
    const customRows = key === CUSTOM_ROWS.section ? ids.filter((id) => id in CUSTOM_ROWS.rows) : [];
    const more = ids.filter((id) => MORE_ROWS.has(id));
    const own = key === 'render/effects' ? ids.filter((id) => isChanged(n, id)) : [];
    const back = key === 'render/effects' && toGame && <Btn size="sm" disabled={own.length === 0} onClick={() => toGame(own)}>{t('rows.toGame')}</Btn>;
    return (
      <SetSection key={key} title={title} right={back}>
        {first}
        {draw(ids.filter((id) => !customRows.includes(id) && !more.includes(id)))}
        {more.length > 0 && (
          <Fold label={i18next.t('common:actions.more')} summary={more.map((id) => n.rows[id]!.label).join(' │ ')} autoOpen={hl != null && more.includes(hl)}>
            {draw(more)}
          </Fold>
        )}
        {customRows.length > 0 && <h4 className={styles.customHead}>{i18next.t('settingsItems:options.render_quality.custom')}</h4>}
        {draw(customRows)}
      </SetSection>
    );
  };

  return <>{CHAR_SECTIONS.filter((s) => s.tab === tab).map((s, i) => section(s.id, s.title(), s.rows.filter((id) => visible(n, id)), i === 0 ? lead : undefined))}</>;
}
