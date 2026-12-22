import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listHintText } from '../../bridge/platformText';
import type { BlacklistField, WireBlacklist } from '../../domain/wire';
import { Btn, Field, Select, Switch } from '../../ui';
import { GameSeg } from '../../ui/game';
import { AllowList } from './AllowList';
import { addBlacklist, failure, removeBlacklist, restoreBlacklist, setBlacklistMode } from './api';
import { ChipList } from './ChipList';
import { useSettings } from './ctx';
import { Slab } from './Slab';
import styles from './groups.module.css';

const FIELD: BlacklistField[] = ['app_names', 'bundle_ids', 'domains', 'title_patterns'];
const MODE: Array<WireBlacklist['mode']> = ['allow', 'deny'];

/** 不看的应用和网站: agentd's blacklist; adding can also delete what it already recorded from those windows. */
export function ExcludeList() {
  const { t } = useTranslation(['settings', 'common']);
  const { model, ro: groupRo, agentdOff, blacklist, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const [field, setField] = useState<BlacklistField>('app_names');
  const [value, setValue] = useState('');
  const [purge, setPurge] = useState(false);
  const [adding, setAdding] = useState(false);
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });

  const entries = blacklist ? FIELD.flatMap((f) => (blacklist[f] ?? []).map((v) => ({ field: f, value: v }))) : [];
  const add = () => {
    const v = value.trim();
    if (!v || adding) return;
    const send = () => {
      setAdding(true);
      return addBlacklist(field, v, purge)
        .then((r) => {
          setValue('');
          reload(purge ? 'purged' : 'blacklist');
          const n = Object.values(r.deleted).reduce((a, b) => a + b, 0);
          model.notify({ message: purge ? t('exclude.addedPurged', { value: v, count: n }) : t('lists.added', { value: v }) });
        }, fail(t('lists.addFailed', { value: v })))
        .finally(() => setAdding(false));
    };
    if (!purge) return void send();
    model.ask({
      title: t('exclude.purgeTitle', { value: v }),
      danger: true,
      warning: t('exclude.purgeWarning'),
      note: t('exclude.purgeNote'),
      confirmLabel: t('exclude.purgeConfirm'),
      onConfirm: send,
    });
  };
  const remove = (f: BlacklistField, v: string) =>
    void removeBlacklist(f, v).then(() => {
      reload('blacklist');
      model.notify({ message: t('exclude.removed', { value: v }) });
    }, fail(t('exclude.removeFailed', { value: v })));
  const restore = () =>
    model.ask({
      title: t('exclude.restoreTitle'),
      note: t('exclude.restoreNote'),
      confirmLabel: t('common:actions.resetToDefault'),
      onConfirm: () =>
        restoreBlacklist().then((r) => {
          reload('blacklist');
          model.notify({ message: r.added ? t('exclude.restored', { count: r.added }) : t('exclude.restoredNone') });
        }, fail(t('exclude.restoreFailed'))),
    });
  const setMode = (m: string) =>
    void setBlacklistMode(m as WireBlacklist['mode']).then(() => {
      reload('blacklist');
      model.notify({ message: t('exclude.modeSet', { mode: t(`lists.mode.${m as WireBlacklist['mode']}`) }) });
    }, fail(t('exclude.modeFailed')));
  const modeSeg = (
    <GameSeg label={t('exclude.mode')} value={blacklist?.mode ?? ''} options={MODE.map((m) => ({ value: m, label: t(`lists.mode.${m}`) }))} disabled={ro || blacklist == null} onChange={setMode} />
  );

  if (blacklist?.mode === 'allow') return <AllowList right={modeSeg} />;
  return (
    <Slab id="exclude" title={t('exclude.title')} desc={blacklist?.incognito ? t('exclude.descIncognito') : t('exclude.desc')} right={modeSeg}>
      <ChipList entries={entries} foldId="exclude-rest" lead={blacklist == null && <span className={styles.t2}>—</span>} disabled={ro} onRemove={remove} />
      <div className={styles.chips}>
        <Select label={t('exclude.type')} value={field} width={120} options={FIELD.map((f) => ({ value: f, label: t(`lists.field.${f}.label`) }))} disabled={ro} onChange={(v) => setField(v as BlacklistField)} />
        <Field
          label={t('exclude.value')}
          placeholder={listHintText(field)}
          value={value}
          disabled={ro}
          onChange={setValue}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && add()}
        />
        <span className={styles.t2}>{t('exclude.purge')}</span>
        <Switch checked={purge} label={t('exclude.purge')} disabled={ro} onChange={setPurge} />
        <Btn loading={adding} disabled={ro || !value.trim()} onClick={add}>
          {t('lists.add')}
        </Btn>
        {!ro && <Btn variant="link" onClick={restore}>{t('exclude.restore')}</Btn>}
      </div>
    </Slab>
  );
}
