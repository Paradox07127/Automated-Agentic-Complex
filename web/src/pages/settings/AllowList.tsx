import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AllowField } from '../../domain/wire';
import { Btn, Field, Fold, IconBtn, Select } from '../../ui';
import { addAllow, failure, removeAllow } from './api';
import { useSettings } from './ctx';
import { Slab } from './Slab';
import styles from './groups.module.css';

const FIELD: AllowField[] = ['app_names', 'bundle_ids', 'domains'];
/** Chips shown before the fold; the fold takes the rest only when they are more than 3. */
const FOLD = 8;
const FLAT = 3;

/** ExcludeList in mode allow: only the windows on agentd's allow list are read; `right` is the mode control. */
export function AllowList({ right }: { right: ReactNode }) {
  const { t } = useTranslation('settings');
  const { model, ro: groupRo, agentdOff, blacklist, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const [field, setField] = useState<AllowField>('app_names');
  const [value, setValue] = useState('');
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });

  const entries = blacklist ? FIELD.flatMap((f) => blacklist.allow[f].map((v) => ({ field: f, value: v }))) : [];
  const shown = entries.length > FOLD + FLAT ? entries.slice(0, FOLD) : entries;
  const rest = entries.slice(shown.length);
  const add = () => {
    const v = value.trim();
    if (!v) return;
    void addAllow(field, v).then(() => {
      setValue('');
      reload('blacklist');
      model.notify({ message: t('lists.added', { value: v }) });
    }, fail(t('lists.addFailed', { value: v })));
  };
  const remove = (f: AllowField, v: string) =>
    void removeAllow(f, v).then(() => {
      reload('blacklist');
      model.notify({ message: t('allow.removed', { value: v }) });
    }, fail(t('allow.removeFailed', { value: v })));

  const chip = (x: { field: AllowField; value: string }) => (
    <span key={`${x.field}:${x.value}`} className={styles.xchip}>
      {t(`lists.prefix.${x.field}`)} │ {x.value}
      <IconBtn icon="close" size="sm" label={t('lists.removeLabel', { value: x.value })} disabled={ro} onClick={() => remove(x.field, x.value)} />
    </span>
  );

  return (
    <Slab id="exclude" title={t('allow.title')} right={right}>
      <div className={styles.chips}>
        {entries.length === 0 && <span className={styles.t2}>{t('allow.empty')}</span>}
        {shown.map(chip)}
      </div>
      {rest.length > 0 && (
        <Fold id="allow-rest" label={t('lists.rest')} count={rest.length} summary={rest.map((x) => x.value).join(t('listSep'))}>
          <div className={styles.chips}>{rest.map(chip)}</div>
        </Fold>
      )}
      <div className={styles.chips}>
        <Select label={t('allow.type')} value={field} width={120} options={FIELD.map((f) => ({ value: f, label: t(`lists.field.${f}.label`) }))} disabled={ro} onChange={(v) => setField(v as AllowField)} />
        <Field
          label={t('allow.value')}
          placeholder={t(`lists.field.${field}.hint`)}
          value={value}
          disabled={ro}
          onChange={setValue}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <Btn disabled={ro || !value.trim()} onClick={add}>
          {t('lists.add')}
        </Btn>
      </div>
    </Slab>
  );
}
