import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BlacklistField } from '../../domain/wire';
import { Btn, Field, Fold, IconBtn, Select, Switch } from '../../ui';
import { addBlacklist, failure, removeBlacklist, restoreBlacklist } from './api';
import { cleanDomain, pasteCleaned } from './cleanInput';
import { useSettings } from './ctx';
import { Slab } from './Slab';
import styles from './groups.module.css';

const FIELDS: BlacklistField[] = ['app_names', 'bundle_ids', 'domains', 'titles'];
/** Chips shown before the fold; the fold takes the rest only when they are more than 3. */
const CHIPS = 8;
const FLAT = 3;

/** The line that adds an entry; `purge` also deletes what is recorded. */
const NEW: { field: BlacklistField; value: string; purge: boolean } = { field: 'app_names', value: '', purge: false };

/**
 * 不看的应用和网站: agentd's blacklist as removable chips and a line to add to it, which can also delete what was already recorded
 * from those windows. What an earlier version kept stands first: a list of the only windows to read, which hides all until it is
 * removed, and window titles that were patterns, to be written again.
 */
export function ExcludeList() {
  const { t } = useTranslation(['settings', 'common']);
  const { model, ro: groupRo, agentdOff, blacklist, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const [{ field, value, purge }, setDraft] = useState(NEW);
  const set = (d: Partial<typeof NEW>) => setDraft((was) => ({ ...was, ...d }));
  const [adding, setAdding] = useState(false);
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger' });

  const entries = blacklist ? (['mode', 'title_patterns', ...FIELDS] as const).flatMap((f) => blacklist[f].map((v) => ({ field: f, value: v }))) : [];
  const shown = entries.length > CHIPS + FLAT ? entries.slice(0, CHIPS) : entries;
  const rest = entries.slice(shown.length);
  const add = () => {
    const v = field === 'domains' ? cleanDomain(value) : value.trim();
    if (!v || adding) return;
    const send = () => {
      setAdding(true);
      return addBlacklist(field, v, purge)
        .then((r) => {
          set({ value: '' });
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
      alarm: t('exclude.purgeWarning'),
      note: t('exclude.purgeNote'),
      confirmLabel: t('exclude.purgeConfirm'),
      onConfirm: send,
    });
  };
  const text = ({ field: f, value: v }: (typeof entries)[number]) => (f === 'mode' ? t('exclude.onlyListed') : v);
  const remove = ({ field: f, value: v }: (typeof entries)[number]) =>
    void removeBlacklist(f, v).then(() => {
      reload('blacklist');
      model.notify({ message: t('exclude.removed', { value: text({ field: f, value: v }) }) });
    }, fail(t('exclude.removeFailed', { value: text({ field: f, value: v }) })));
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
  const chip = (x: (typeof entries)[number]) => (
    <span key={`${x.field}:${x.value}`} className={styles.xchip}>
      {t(`lists.prefix.${x.field}`)} │ {text(x)}
      <IconBtn icon="close" size="sm" label={t('lists.removeLabel', { value: text(x) })} disabled={ro} onClick={(e) => e.detail < 2 && remove(x)} />
    </span>
  );

  return (
    <Slab
      id="exclude"
      title={t('exclude.title')}
      desc={t('exclude.descIncognito')}
    >
      <div className={styles.chips}>
        {blacklist == null && <span className={styles.t2}>—</span>}
        {shown.map(chip)}
      </div>
      {rest.length > 0 && (
        <Fold id="exclude-rest" label={t('lists.rest')} count={rest.length} summary={rest.map(text).join(t('listSep'))}>
          <div className={styles.chips}>{rest.map(chip)}</div>
        </Fold>
      )}
      <div className={styles.chips}>
        <Select label={t('exclude.type')} value={field} width={120} options={FIELDS.map((f) => ({ value: f, label: t(`lists.field.${f}.label`) }))} disabled={ro} onChange={(v) => set({ field: v as BlacklistField })} />
        <Field
          label={t('exclude.value')}
          placeholder={t(`lists.field.${field}.hint`)}
          value={value}
          disabled={ro}
          spellCheck={field === 'domains' ? false : undefined}
          autoCapitalize={field === 'domains' ? 'off' : undefined}
          autoCorrect={field === 'domains' ? 'off' : undefined}
          onPaste={field === 'domains' ? (e) => pasteCleaned(e, value, cleanDomain, (v) => set({ value: v })) : undefined}
          onChange={(v) => set({ value: v })}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && add()}
        />
        <span className={styles.t2}>{t('exclude.purge')}</span>
        <Switch checked={purge} label={t('exclude.purge')} disabled={ro} onChange={(on) => set({ purge: on })} />
        <Btn loading={adding} disabled={ro || !value.trim()} onClick={add}>
          {t('lists.add')}
        </Btn>
        {!ro && <Btn onClick={restore}>{t('exclude.restore')}</Btn>}
      </div>
    </Slab>
  );
}
