import { type Dispatch, type SetStateAction, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listHintText } from '../../bridge/platformText';
import type { AllowField, BlacklistField, WireBlacklist } from '../../domain/wire';
import { Btn, Field, Fold, IconBtn, Select, Switch } from '../../ui';
import { GameSeg } from '../../ui/game';
import { addAllow, addBlacklist, failure, removeAllow, removeBlacklist, restoreBlacklist, setBlacklistMode } from './api';
import { useSettings } from './ctx';
import { Slab } from './Slab';
import styles from './groups.module.css';

const ALLOW_FIELD: AllowField[] = ['app_names', 'bundle_ids', 'domains'];
const MODE: Array<WireBlacklist['mode']> = ['allow', 'deny'];
/** Chips shown before the fold; the fold takes the rest only when they are more than 3. */
const CHIPS = 8;
const FLAT = 3;

/** The line that adds an entry; `purge` also deletes what is recorded. */
const NEW: { field: BlacklistField; value: string; purge: boolean } = { field: 'app_names', value: '', purge: false };

/** 不看的应用和网站: agentd's blacklist, or in mode allow its allow list, the only windows read. */
export function ExcludeList() {
  const allow = useSettings().blacklist?.mode === 'allow';
  // What is half typed for the exclusions outlasts a look at the allow list.
  const draft = useState(NEW);
  return <WindowList key={String(allow)} allow={allow} draft={draft} />;
}

/** One list as removable chips and a line to add to it; adding an exclusion can also delete what was already recorded from those windows. */
function WindowList({ allow, draft }: { allow: boolean; draft: [typeof NEW, Dispatch<SetStateAction<typeof NEW>>] }) {
  const { t } = useTranslation(['settings', 'common']);
  const { model, ro: groupRo, agentdOff, blacklist, reload } = useSettings();
  const ro = groupRo || agentdOff;
  const text = allow ? 'allow' : 'exclude';
  const own = useState(NEW);
  const [{ field, value, purge }, setDraft] = allow ? own : draft;
  const set = (d: Partial<typeof NEW>) => setDraft((was) => ({ ...was, ...d }));
  const [adding, setAdding] = useState(false);
  const fail = (what: string) => (e: unknown) => model.notify({ message: t('lists.failed', { what, reason: failure(e).text }), severity: 'danger', persistent: true });

  const fields: BlacklistField[] = allow ? ALLOW_FIELD : [...ALLOW_FIELD, 'title_patterns'];
  const entries = blacklist ? fields.flatMap((f) => ((allow ? blacklist.allow[f as AllowField] : blacklist[f]) ?? []).map((v) => ({ field: f, value: v }))) : [];
  const shown = entries.length > CHIPS + FLAT ? entries.slice(0, CHIPS) : entries;
  const rest = entries.slice(shown.length);
  const add = () => {
    const v = value.trim();
    if (!v || adding) return;
    const send = () => {
      setAdding(true);
      return (allow ? addAllow(field as AllowField, v) : addBlacklist(field, v, purge))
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
      warning: t('exclude.purgeWarning'),
      note: t('exclude.purgeNote'),
      confirmLabel: t('exclude.purgeConfirm'),
      onConfirm: send,
    });
  };
  const remove = (f: BlacklistField, v: string) =>
    void (allow ? removeAllow(f as AllowField, v) : removeBlacklist(f, v)).then(() => {
      reload('blacklist');
      model.notify({ message: t(`${text}.removed`, { value: v }) });
    }, fail(t(`${text}.removeFailed`, { value: v })));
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
  const chip = (x: (typeof entries)[number]) => (
    <span key={`${x.field}:${x.value}`} className={styles.xchip}>
      {t(`lists.prefix.${x.field}`)} │ {x.value}
      <IconBtn icon="close" size="sm" label={t('lists.removeLabel', { value: x.value })} disabled={ro} onClick={() => remove(x.field, x.value)} />
    </span>
  );

  return (
    <Slab
      id="exclude"
      title={t(`${text}.title`)}
      desc={allow ? undefined : blacklist?.incognito ? t('exclude.descIncognito') : t('exclude.desc')}
      right={<GameSeg label={t('exclude.mode')} value={blacklist?.mode ?? ''} options={MODE.map((m) => ({ value: m, label: t(`lists.mode.${m}`) }))} disabled={ro || blacklist == null} onChange={setMode} />}
    >
      <div className={styles.chips}>
        {allow ? entries.length === 0 && <span className={styles.t2}>{t('allow.empty')}</span> : blacklist == null && <span className={styles.t2}>—</span>}
        {shown.map(chip)}
      </div>
      {rest.length > 0 && (
        <Fold id={`${text}-rest`} label={t('lists.rest')} count={rest.length} summary={rest.map((x) => x.value).join(t('listSep'))}>
          <div className={styles.chips}>{rest.map(chip)}</div>
        </Fold>
      )}
      <div className={styles.chips}>
        <Select label={t(`${text}.type`)} value={field} width={120} options={fields.map((f) => ({ value: f, label: t(`lists.field.${f}.label`) }))} disabled={ro} onChange={(v) => set({ field: v as BlacklistField })} />
        <Field
          label={t(`${text}.value`)}
          placeholder={listHintText(field)}
          value={value}
          disabled={ro}
          onChange={(v) => set({ value: v })}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && add()}
        />
        {!allow && (
          <>
            <span className={styles.t2}>{t('exclude.purge')}</span>
            <Switch checked={purge} label={t('exclude.purge')} disabled={ro} onChange={(on) => set({ purge: on })} />
          </>
        )}
        <Btn loading={adding} disabled={ro || !value.trim()} onClick={add}>
          {t('lists.add')}
        </Btn>
        {!allow && !ro && <Btn variant="link" onClick={restore}>{t('exclude.restore')}</Btn>}
      </div>
    </Slab>
  );
}
