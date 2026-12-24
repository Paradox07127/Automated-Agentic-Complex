// The card that asks what a feature may read as it is turned on.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { SRow, Switch } from '../../ui';
import type { Vals } from './fields';
import type { SettingsModel } from './model';
import { labelOf } from './registry';
import styles from './rows.module.css';

type Picked = Partial<Record<'wintext' | 'typing' | 'bgshot' | 'shot', boolean>>;

/** The switches asked with a plug-in, and how each stands before the user picks; one already on stays on. */
const READINGS: Partial<Record<PluginId, Picked>> = {
  screen_awareness: { wintext: true, typing: false, bgshot: false },
  screen_reading: { shot: false },
  computer_use: { shot: false },
};

/** What turning these plug-ins on asks; screenshots on already are not asked again. */
export function readingsOf(ids: readonly PluginId[], vals: Vals): Picked {
  const { shot, ...rows }: Picked = Object.assign({}, ...ids.map((p) => READINGS[p]));
  for (const id of Object.keys(rows) as (keyof typeof rows)[]) rows[id] ||= vals[id] === true;
  return { ...rows, ...(shot !== undefined && vals.shot !== true && { shot }) };
}

function Readings({ rows, onPick }: { rows: Picked; onPick: (rows: Picked) => void }) {
  const { t } = useTranslation('settingsGroups');
  const [picked, setPicked] = useState(rows);
  return (
    <>
      {(Object.keys(picked) as (keyof Picked)[]).map((id) => {
        const pick = (on: boolean) => {
          const next = { ...picked, [id]: on };
          setPicked(next);
          onPick(next);
        };
        return <SRow key={id} id={`ask-${id}`} title={labelOf(id)} desc={<span className={styles.whole}>{t(`see.${id}Desc`)}</span>} control={<Switch label={labelOf(id)} checked={picked[id] === true} onChange={pick} />} />;
      })}
    </>
  );
}

/** Asks for `rows`, then `save`s what was picked. Resolves what `save` does, false when it was cancelled. */
export const askReadings = (model: Pick<SettingsModel, 'ask'>, title: string, rows: Picked, confirmLabel: string, save: (picked: Picked) => Promise<boolean>, note?: string) =>
  new Promise<boolean>((resolve) => {
    let picked = rows;
    model.ask({ title, note, children: <Readings rows={rows} onPick={(next) => (picked = next)} />, confirmLabel, onConfirm: async () => resolve(await save(picked)), onCancel: () => resolve(false) });
  });

export const ASKED = 'screen-text';

/** Asks once about each switch that would read more than an earlier version did; null: not answered yet. */
export async function askMerged(model: Pick<SettingsModel, 'ask' | 'set' | 'vals'>): Promise<void> {
  const { guide } = getBridge();
  if ((await guide.state()).seen.includes(ASKED)) return;
  const rows: Picked = Object.fromEntries(['wintext', 'bgshot'].filter((id) => model.vals[id] === null).map((id) => [id, false]));
  let tried = false;
  const save = async (picked: Picked) => {
    tried = true;
    const [[id, on], ...others] = Object.entries(picked) as [[string, boolean], ...[string, boolean][]];
    return (await model.set(id, on, Object.fromEntries(others))) !== false;
  };
  const answered = await askReadings(model, i18next.t('settings:readings.merged'), rows, i18next.t('settings:readings.confirm'), save, i18next.t('settings:readings.stopped'));
  if (!answered && !tried) await guide.mark(ASKED);
}
