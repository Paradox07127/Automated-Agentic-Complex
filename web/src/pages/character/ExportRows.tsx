import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExportItem } from '../../bridge/character';
import rows from '../mmd/ImportDialog.module.css';
import styles from './Page.module.css';

const KINDS = ['outfit', 'motion', 'music'] as const;

/** What the user added to her, all ticked; `onChange` gets what is left out. Music goes with its motion only. */
export function ExportRows({ items, onChange }: { items: ExportItem[]; onChange: (leftOut: ExportItem[]) => void }) {
  const { t } = useTranslation('character');
  const [left, setLeft] = useState<ExportItem[]>([]);
  const silenced = (x: ExportItem) => x.kind === 'music' && left.some((y) => y.kind === 'motion' && y.id === x.id);
  const toggle = (x: ExportItem) => {
    const next = left.includes(x) ? left.filter((y) => y !== x) : [...left, x];
    setLeft(next);
    onChange(next);
  };
  return (
    <div className={styles.exportRows}>
      {KINDS.map((kind) => {
        const of = items.filter((x) => x.kind === kind);
        return of.length > 0 && (
          <fieldset key={kind} className={rows.group}>
            <legend className={rows.head}>{t(`page.export.${kind}`)}</legend>
            <ul className={rows.bodies}>
              {of.map((x) => (
                <li key={x.id} className={rows.body}>
                  <label className={rows.pick} title={silenced(x) ? t('page.export.withMotion') : undefined}>
                    <input type="checkbox" className={rows.box} checked={!left.includes(x) && !silenced(x)} disabled={silenced(x)} onChange={() => toggle(x)} />
                    <span className={rows.label}>{x.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
    </div>
  );
}
