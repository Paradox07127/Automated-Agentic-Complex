import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useHotkeyLabels } from '../../shell/hotkeys';
import { del, put, seg } from '../../bridge/agentd';
import { codeText, explain } from '../../domain/errorText';
import { localized, offWhy, PLUGIN_TABLE_KEY, type UserPlugin, type UserPluginSetting } from '../../shell/pluginTable';
import { Confirm } from '../../shell/feedback';
import { prerequisiteReason, unmet } from '../../shell/switches';
import { toast } from '../../shell/toast';
import { Btn, Field, Select, SRow, Switch } from '../../ui';
import { useSettings } from '../settings/ctx';
import { SettleSlider } from '../settings/SettleSlider';
import { costText, effectOf, entriesOf, iconOf, nameOf, outboundOf, type FeatureEntry } from './entries';
import { MateChip, PermNeed } from './Detail';
import { DetailFrame, Part, type FrameState } from './DetailFrame';
import { PluginForm } from './PluginForm';
import type { FeatureGraph, FeatureItem } from './graph';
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
  frame: FrameState;
  onPick: (id: string) => void;
  onRemoved: () => void;
}

/** What it needs, sends and costs is as agentd works it out from its inputs; each change takes effect at once. */
export function PluginDetail({ entry, graph, items, on, frame, onPick, onRemoved }: PluginDetailProps) {
  const { t } = useTranslation(['userPlugins', 'settings', 'common']);
  const keys = useHotkeyLabels();
  const p = entry.user;
  const { perms, runtime, goRow } = useSettings();
  const { busy, save, refresh } = useSavePlugin(p.id);
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const name = nameOf(p.id, p);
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
  // Of the alternatives the one that runs, else the first: what turning it on would need.
  const needs = p.requires.flatMap((r) => {
    const alts = r.split('|').filter((a) => items.some((it) => it.id === a));
    return alts.find(on) ?? alts[0] ?? [];
  });
  const permRows = p.permissions.flatMap((kind) => {
    const row = perms.find((r) => r.kind === kind);
    return row && row.state !== 'unsupported' ? [<PermNeed key={kind} row={row} />] : [];
  });

  return (
    <>
      <DetailFrame
        {...frame}
        name={name}
        icon={iconOf(entry.icon)}
        src={p.icon}
        state={graph.nodes.find((n) => n.id === p.id)!.state}
        what={broken ? t('detail.broken', { reason: p.reason ?? '' }) : (p.reason === 'state_unreadable' && codeText(p.reason)) || effectOf(entry)}
        power={broken ? null : { on: p.on, disabled: busy, onChange: (next) => void save({ on: next }) }}
        notice={blocked && (
          <div className={styles.warn}>
            <span>{lacks.length > 0 ? prerequisiteReason(lacks) : blocked}</span>
            {p.state === 'missing_account' && (
              <Btn size="sm" go onClick={() => goRow('kcur')}>
                {t('settings:feature.action.account')}
              </Btn>
            )}
          </div>
        )}
        links={
          <>
            {p.prompt != null && <Btn size="sm" onClick={() => setEditing(true)}>{t('detail.edit')}</Btn>}
            <Btn size="sm" onClick={() => setAsking(true)}>{t('detail.remove')}</Btn>
          </>
        }
        first={!broken && p.settings.length > 0 ? 'set' : 'intro'}
        intro={
          <>
            <Part
              title={t('settings:featureBoard.intro.needs')}
              rows={[
                { key: 'from', name: t('detail.from'), value: [t(p.prompt == null ? 'install.file' : 'detail.made'), p.author, p.version].filter(Boolean).join(' · ') },
                ...(needs.length ? [{ key: 'needs', name: t('settings:featureBoard.needs'), value: <span className={styles.alts}>{needs.map((a) => <MateChip key={a} id={a} name={nameOf(a)} lit={on(a)} onPick={onPick} />)}</span> }] : []),
                ...(broken ? [] : [{ key: 'perm', name: t('settings:featureBoard.perm'), value: permRows.length ? <span className={styles.alts}>{permRows}</span> : t('settings:featureBoard.permNone') }]),
              ]}
            />
            {!broken && (
              <>
                <Part
                  title={t('settings:featureBoard.intro.send')}
                  end={<small>{t('detail.computed')}</small>}
                  rows={[
                    { key: 'sends', name: t('settings:featureBoard.sends'), value: outboundOf(p).join(t('listSep')) },
                    { key: 'cost', name: t('settings:featureBoard.cost'), value: costText(p.cost, runtime) },
                  ]}
                />
                <Part title={t(p.on ? 'settings:featureBoard.where' : 'settings:featureBoard.whereOff')} rows={entriesOf(entry, keys.hk_new).map((e, i) => ({ key: String(i), name: e.place, value: e.what }))} />
              </>
            )}
          </>
        }
        settings={
          <>
            {p.settings.length > 0 ? (
              <div className={styles.rows}>
                {p.settings.map((row) => (
                  <SettingRow key={row.key} row={row} disabled={!p.on} onSave={(value) => save({ settings: { [row.key]: value } })} />
                ))}
              </div>
            ) : (
              <p className={styles.none}>{t('settings:featureBoard.noSettings')}</p>
            )}
            <Part title={t('detail.skipped')} rows={p.skipped.map((s, i) => ({ key: String(i), name: localized(s.name), value: <span title={s.reason}>{t('detail.newer')}</span> }))} />
          </>
        }
      />
      {editing && <PluginForm plugin={p} on={on} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
      {asking && (
        <Confirm danger tail="del" busy={removing} title={t('detail.removeTitle', { name })} note={t('detail.removeBody')} confirmLabel={t('detail.removeConfirm')} onCancel={() => setAsking(false)} onConfirm={() => void remove()} />
      )}
    </>
  );
}
