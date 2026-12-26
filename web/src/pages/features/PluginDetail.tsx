import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { del, put, seg } from '../../bridge/agentd';
import { codeText, explain } from '../../domain/errorText';
import { localized, offWhy, PLUGIN_TABLE_KEY, type UserPlugin, type UserPluginSetting } from '../../shell/pluginTable';
import { Confirm } from '../../shell/feedback';
import { unmet } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Field, KV, Pill, Select, SRow, StatusTag, Switch } from '../../ui';
import { FeatureIcon } from '../../ui/game';
import { useSettings } from '../settings/ctx';
import { SettleSlider } from '../settings/SettleSlider';
import { costText, effectOf, entriesOf, iconOf, nameOf, outboundOf, type FeatureEntry } from './entries';
import { PermNeed } from './Detail';
import { PluginForm } from './PluginForm';
import { TAG_TONE, type FeatureGraph, type FeatureItem } from './graph';
import styles from './board.module.css';

/**
 * A text row: the typed text until it is saved; the saved one again when agentd refuses it or the table brings another, unless
 * more was typed while the save ran.
 */
function TextSetting({ title, value, onSave }: { title: string; value: string; onSave: (value: unknown) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value);
  const [was, setWas] = useState(value);
  const [sent, setSent] = useState<string | null>(null);
  if (was !== value) {
    setWas(value);
    if (draft === was || draft === sent) setDraft(value);
  }
  const save = async () => {
    if (draft === value) return;
    const v = draft;
    setSent(v);
    const ok = await onSave(v);
    setSent(null);
    if (!ok) setDraft((d) => (d === v ? value : d));
  };
  return <Field label={title} size="sm" value={draft} onChange={setDraft} onBlur={() => void save()} />;
}

function SettingRow({ row, onSave, disabled }: { row: UserPluginSetting; onSave: (value: unknown) => Promise<boolean>; disabled: boolean }) {
  const { t } = useTranslation('settings');
  const title = localized(row.title);
  let control: ReactNode;
  if (row.kind === 'switch') control = <Switch checked={row.value} label={title} onChange={onSave} />;
  else if (row.kind === 'select')
    control = <Select value={row.value} label={title} options={row.options.map((o) => ({ value: o.value, label: localized(o.label) }))} onChange={onSave} />;
  else if (row.kind === 'slider')
    control = <SettleSlider value={row.value} min={row.min} max={row.max} step={row.step} defaultValue={row.default} label={title} onSettle={onSave} />;
  else control = <TextSetting title={title} value={row.value} onSave={onSave} />;
  return <SRow id={`plugin-${row.key}`} title={title} control={control} data-row={row.key} disabled={disabled} disabledReason={t('featureBoard.settingsOff')} />;
}

/** A user plug-in's switch and settings, saved with agentd's PUT /plugins/:id; false when agentd refused. */
function useSavePlugin(id: string) {
  const { t } = useTranslation('userPlugins');
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: PLUGIN_TABLE_KEY });
  const save = async (body: { on?: boolean; settings?: Record<string, unknown> }) => {
    setBusy(true);
    try {
      await put(`/plugins/${seg(id)}`, body);
      await refresh();
      return true;
    } catch (e) {
      toast(t('detail.saveFailed', { reason: explain(e).text }), { severity: 'danger' });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, save, refresh };
}

interface PluginDetailProps {
  entry: FeatureEntry & { user: UserPlugin };
  graph: FeatureGraph;
  items: readonly FeatureItem[];
  on: (id: string) => boolean;
  onPick: (id: string) => void;
  onRemoved: () => void;
}

/** What it needs, sends and costs is as agentd works it out from its inputs; each change takes effect at once. */
export function PluginDetail({ entry, graph, items, on, onPick, onRemoved }: PluginDetailProps) {
  const { t } = useTranslation(['userPlugins', 'settings', 'common']);
  const p = entry.user;
  const { perms, runtime, goRow } = useSettings();
  const { busy, save, refresh } = useSavePlugin(p.id);
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const name = nameOf(p.id, p);
  const state = graph.nodes.find((n) => n.id === p.id)!.state;
  const broken = p.state === 'broken';
  const remove = async () => {
    setRemoving(true);
    try {
      await del(`/plugins/${seg(p.id)}`);
      toast(t('detail.removed', { name }));
      onRemoved();
      await refresh();
    } catch (e) {
      toast(t('detail.removeFailed', { reason: explain(e).text }), { severity: 'danger' });
    } finally {
      setRemoving(false);
      setAsking(false);
    }
  };
  // Switched on, but agentd cannot run its actions: why, as 快速输入 and ⌘K say it.
  const blocked = p.on && (p.state === 'missing_account' || p.state === 'missing_prerequisite') ? offWhy(p) : null;

  const lacks = unmet(p.requires, on);
  const need: Array<{ key: string; value: ReactNode }> = [
    {
      key: t('detail.from'),
      value: [t(p.prompt == null ? 'install.file' : 'detail.made'), p.author, p.version].filter((x): x is string => !!x).map((x) => (
        <span key={x} className={styles.chip}>
          {x}
        </span>
      )),
    },
  ];
  if (p.requires.length)
    need.push({
      key: t('settings:featureBoard.needs'),
      // Of the alternatives the one that runs, else the first: what turning it on would need.
      value: p.requires.flatMap((r) => {
        const alts = r.split('|').filter((a) => items.some((it) => it.id === a));
        const a = alts.find(on) ?? alts[0];
        return a
          ? [
              <span key={r} className={styles.alts} data-miss={lacks.includes(r) || undefined}>
                <button type="button" className={styles.chip} data-on={on(a) || undefined} onClick={() => onPick(a)}>
                  {nameOf(a)}
                </button>
              </span>,
            ]
          : [];
      }),
    });
  const permRows = p.permissions.flatMap((kind) => {
    const row = perms.find((r) => r.kind === kind);
    return row && row.state !== 'unsupported' ? [<PermNeed key={kind} row={row} />] : [];
  });
  const [icon, size] = iconOf(entry.icon);
  const entries = entriesOf(entry);

  return (
    <div className={styles.detail}>
      <div className={styles.scroll}>
        <header className={styles.dh}>
          <FeatureIcon name={icon} src={p.icon} size={Math.round((size * 4) / 3)} tile="big" state={state} />
          <div className={styles.dt}>
            <h3 className={styles.dname}>
              {name}
              <Pill tone={TAG_TONE[state]}>{broken ? t('detail.brokenTag') : t(`settings:featureBoard.tagState.${state}`)}</Pill>
              {blocked && <StatusTag state="blocked" label={t(`settings:feature.state.${p.state as 'missing_account' | 'missing_prerequisite'}`, { n: p.unmet.length })} />}
            </h3>
            <p className={styles.what}>{broken ? t('detail.broken', { reason: p.reason ?? '' }) : (p.reason === 'state_unreadable' && codeText(p.reason)) || effectOf(entry)}</p>
          </div>
        </header>
        {blocked && (
          <div className={styles.why}>
            <span>{blocked}</span>
            {p.state === 'missing_account' && (
              <Btn variant="link" size="sm" onClick={() => goRow('kcur')}>
                {t('settings:feature.action.account')}
              </Btn>
            )}
          </div>
        )}
        <KV items={need} />

        {!broken && (
          <>
            {p.prompt == null && <h4 className={styles.sec}>{t('settings:featureBoard.settings')}</h4>}
            {p.settings.length ? (
              <div className={styles.rows}>
                {p.settings.map((row) => (
                  <SettingRow key={row.key} row={row} disabled={!p.on} onSave={(value) => save({ settings: { [row.key]: value } })} />
                ))}
              </div>
            ) : (
              p.prompt == null && <p className={styles.none}>{t('settings:featureBoard.noSettings')}</p>
            )}
            {p.skipped.length > 0 && <KV items={p.skipped.map((s) => ({ key: localized(s.name), value: <span title={s.reason}>{t('detail.newer')}</span> }))} />}
            {entries.length > 0 && (
              <>
                <h4 className={styles.sec}>{t(p.on ? 'settings:featureBoard.where' : 'settings:featureBoard.whereOff')}</h4>
                <KV dim={!p.on} items={entries.map((e) => ({ key: e.place, value: e.what }))} />
              </>
            )}
            <h4 className={styles.sec}>
              {t('settings:featureBoard.facts')}
              <small>{t('detail.computed')}</small>
            </h4>
            <KV
              items={[
                { key: t('settings:featureBoard.perm'), value: permRows.length ? permRows : t('settings:featureBoard.permNone') },
                { key: t('settings:featureBoard.sends'), value: outboundOf(p).join(t('listSep')) },
                { key: t('settings:featureBoard.cost'), value: costText(p.cost, runtime) },
              ]}
            />
          </>
        )}
      </div>
      <div className={styles.act}>
        <Btn size="sm" variant="secondary" onClick={() => setAsking(true)}>
          {t('detail.remove')}
        </Btn>
        {p.prompt != null && (
          <Btn size="sm" variant="secondary" onClick={() => setEditing(true)}>
            {t('detail.edit')}
          </Btn>
        )}
        {!broken &&
          (p.on ? (
            <Btn variant="secondary" size="lg" minWidth={180} tail="close" disabled={busy} onClick={() => void save({ on: false })}>
              {t('settings:featureBoard.turnOff')}
            </Btn>
          ) : (
            <Btn variant="primary" size="lg" minWidth={180} disabled={busy} onClick={() => void save({ on: true })}>
              {t('settings:featureBoard.turnOn')}
            </Btn>
          ))}
      </div>
      {editing && <PluginForm plugin={p} on={on} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
      {asking && (
        <Confirm danger tail="del" busy={removing} title={t('detail.removeTitle', { name })} note={t('detail.removeBody')} confirmLabel={t('detail.removeConfirm')} onCancel={() => setAsking(false)} onConfirm={() => void remove()} />
      )}
    </div>
  );
}
