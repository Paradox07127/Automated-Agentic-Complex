import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { listHintText } from '../../bridge/platformText';
import type { AllowField } from '../../domain/wire';
import { Btn, Field, Select } from '../../ui';
import { addAllow, failure, removeAllow } from './api';
import { ChipList } from './ChipList';
import { useSettings } from './ctx';
import { Slab } from './Slab';
import styles from './groups.module.css';

const FIELD: AllowField[] = ['app_names', 'bundle_ids', 'domains'];

/** ExcludeList in mode allow: only the windows on agentd's allow list are read; `right` is the mode control. */
export function AllowList({ right }: { right: ReactNode }) {
  const { t } = useTranslation('settings');
  const { model, ro: groupRo, agentdOff, blacklist, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const [field, setField] = useState<AllowField>('app_names');
  const [value, setValue] = useState('');
  const [adding, setAdding] = useState(false);
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });

  const entries = blacklist ? FIELD.flatMap((f) => blacklist.allow[f].map((v) => ({ field: f, value: v }))) : [];
  const add = () => {
    const v = value.trim();
    if (!v || adding) return;
    setAdding(true);
    void addAllow(field, v)
      .then(() => {
        setValue('');
        reload('blacklist');
        model.notify({ message: t('lists.added', { value: v }) });
      }, fail(t('lists.addFailed', { value: v })))
      .finally(() => setAdding(false));
  };
  const remove = (f: AllowField, v: string) =>
    void removeAllow(f, v).then(() => {
      reload('blacklist');
      model.notify({ message: t('allow.removed', { value: v }) });
    }, fail(t('allow.removeFailed', { value: v })));

  return (
    <Slab id="exclude" title={t('allow.title')} right={right}>
      <ChipList entries={entries} foldId="allow-rest" lead={entries.length === 0 && <span className={styles.t2}>{t('allow.empty')}</span>} disabled={ro} onRemove={remove} />
      <div className={styles.chips}>
        <Select label={t('allow.type')} value={field} width={120} options={FIELD.map((f) => ({ value: f, label: t(`lists.field.${f}.label`) }))} disabled={ro} onChange={(v) => setField(v as AllowField)} />
        <Field
          label={t('allow.value')}
          placeholder={listHintText(field)}
          value={value}
          disabled={ro}
          onChange={setValue}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && add()}
        />
        <Btn loading={adding} disabled={ro || !value.trim()} onClick={add}>
          {t('lists.add')}
        </Btn>
      </div>
    </Slab>
  );
}
