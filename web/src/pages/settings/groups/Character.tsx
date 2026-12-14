import { QUALITY_ROWS, qualityPreset } from '../../../../../protocol/settings/quality.mts';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type SettingValue } from '../../../bridge';
import { RUNTIME_DOWN, useHostCharacter } from '../../../features/character/useHostCharacter';
import i18next from '../../../i18n';
import { toast, type PushToast } from '../../../shell/toast';
import { ErrBar, Skel, Slider, SRow } from '../../../ui';
import { PowerState } from '../../../ui/game';
import type { Toast } from '../../../shell/feedback';
import type { CharTab } from '../../character/sections';
import { isChanged, SettingRows, tabRows } from '../../character/SettingRows';
import { readFail, saveSettings, useCharSettings } from '../../character/settings';
import { useLook } from '../../character/useLook';
import { SettingsCtx } from '../ctx';
import { rowOf } from '../registry';
import styles from './Character.module.css';
import { RenderLoad } from './RenderLoad';

const QUALITY = 'rnd.quality';
const TIER_ROWS = Object.keys(QUALITY_ROWS);

/** 画面's 角色大小, atop 画质与性能: her size on the desktop, sent as the slider moves; only the newest request rolls back when it fails.
 *  Held while she is not running: the size goes to the running renderer only, and she comes back at the size she last reported. */
export function SizeRow({ toast, offline }: { toast: Toast; offline: boolean }) {
  const { t } = useTranslation('settingsGroups');
  const look = useLook();
  const asked = useRef(0);
  const setSize = (v: number) => {
    const was = look.scale;
    const k = ++asked.current;
    look.setScale(v);
    void getBridge()
      .avatar.setScale(v / 100)
      .catch((e: unknown) => {
        if (k === asked.current) look.setScale(was);
        const code = (e as { code?: string } | null)?.code;
        toast(code === 'not_implemented' ? t('character.scaleUnsupported') : t('character.scaleNoReply'), { severity: 'danger' });
      });
  };
  return (
    <SRow
      id="look-scale"
      title={t('character.size')}
      desc={i18next.t('settings:rowDesc.lookScale')}
      data-size-row=""
      control={<Slider label={t('character.size')} min={50} max={200} step={5} value={look.scale} defaultValue={100} unit="%" disabled={offline} onChange={setSize} />}
    />
  );
}

/** 行为: how the desktop character moves, reacts to windows and touch, and what floats over her; the same for every character. */
export function BehaviorGroup() {
  return <CharGroup tab="behavior" />;
}

/** 画面: how the desktop character is drawn (quality, light, shadow, camera, weather, stage); the same for every character. */
export function RenderGroup() {
  return <CharGroup tab="render" />;
}

/** One group: its sections, and 恢复本页默认（N）in the page's bottom bar while a row is changed; each row saves at once through
 *  settings.save, which the desktop character takes live, and a changed row's ↺ puts its default back. */
export function CharGroup({ tab }: { tab: CharTab }) {
  const { t } = useTranslation(['settingsGroups', 'common']);
  const { q, merge } = useCharSettings();
  const page = useContext(SettingsCtx);
  const item = page?.item ?? null;
  const setPageReset = page?.setPageReset;
  const avatar = getBridge().capabilities.avatar;
  const host = useHostCharacter(avatar);
  const offline = host.avatar != null && RUNTIME_DOWN.has(host.avatar.state);
  // Restart rows saved, each true once she has left `running` since its save: the next `running` drops it.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const up = useRef(true);
  const [failed, setFailed] = useState<Record<string, string>>({});
  // Saves still out: 恢复默认 waits for them, as it builds its payload from the merged values.
  const [saving, setSaving] = useState(0);
  // Per row, the newest save merged: an older answer does not land over a newer one.
  const sent = useRef(0);
  const merged = useRef<Record<string, number>>({});
  const n = q.data;
  // The saved values as they are now: an undo from an older render's toast reads these.
  const now = useRef(n);
  now.current = n;

  const loaded = n != null;
  useEffect(() => {
    if (loaded && item) document.getElementById(`set-${rowOf(item)}`)?.scrollIntoView?.({ block: 'center' });
  }, [loaded, item]);

  useEffect(
    () =>
      getBridge().app.onRuntime((s) => {
        const running = s.processes.avatar.state === 'running';
        up.current = running;
        setPending((was) => {
          const ids = Object.keys(was);
          if (running) return ids.some((id) => was[id]) ? Object.fromEntries(ids.filter((id) => !was[id]).map((id) => [id, false])) : was;
          return ids.some((id) => !was[id]) ? Object.fromEntries(ids.map((id) => [id, true])) : was;
        });
      }),
    [],
  );

  // While these rows are open she walks clear of the main window, so a change shows on her.
  useEffect(() => {
    if (!avatar) return;
    getBridge().avatar.keepClearOfMain(true).catch(() => {});
    return () => void getBridge().avatar.keepClearOfMain(false).catch(() => {});
  }, [avatar]);

  const reset = useRef(() => {});
  const changedN = n ? tabRows(n, tab).filter((id) => isChanged(n, id)).length : 0;
  const busy = saving > 0;
  useEffect(() => {
    if (!setPageReset) return;
    setPageReset(changedN ? { n: changedN, busy, run: () => reset.current() } : null);
    return () => setPageReset(null);
  }, [setPageReset, changedN, busy]);

  if (q.isError) return <ErrBar message={t('character.readFailed', { error: readFail(q.error) })} onRetry={() => void q.refetch()} />;
  if (!n) return <Skel rows={8} />;
  const ids = tabRows(n, tab);
  if (ids.length === 0) return <div className={styles.none}>{t('character.none')}</div>;

  const restart = () =>
    void getBridge()
      .supervisor.restart('avatar')
      .then(
        () => toast(t('character.restarting')),
        () => toast(t('character.restartFailed'), { severity: 'danger' }),
      );
  // `quiet`: a slider value sent mid-drag; the released value is saved again with its toast, a failure stays on the row.
  const save = (changes: Record<string, SettingValue>, fail: string, quiet = false, say: PushToast = toast) => {
    // Merge the complete preset at once, including the restart badges of the rows that changed.
    const preset = qualityPreset(changes[QUALITY]);
    const applied = { ...changes };
    if (preset) {
      for (const [row, key] of Object.entries(QUALITY_ROWS)) if (n.rows[row] && n.saved[row] !== preset[key]) applied[row] = preset[key];
    } else if (!(QUALITY in changes) && TIER_ROWS.some((row) => row in changes && changes[row] !== n.saved[row])) {
      applied[QUALITY] = 'custom';
    }
    const ids = Object.keys(applied);
    const k = ++sent.current;
    const onRow = (message: string) => setFailed((f) => ({ ...f, ...Object.fromEntries(ids.map((id) => [id, message])) }));
    setSaving((c) => c + 1);
    return saveSettings(changes, { ok: t('common:status.saved'), fail }, n.rows, quiet ? (message, o) => o?.severity === 'danger' && onRow(message) : say).then((ok) => {
      setSaving((c) => c - 1);
      if (!ok) return false;
      setFailed((f) => Object.fromEntries(Object.entries(f).filter(([id]) => !ids.includes(id))));
      const fresh = ids.filter((id) => k > (merged.current[id] ?? 0));
      for (const id of fresh) merged.current[id] = k;
      merge(Object.fromEntries(fresh.map((id) => [id, applied[id]!])));
      const restarts = ids.filter((id) => n.rows[id]?.restart === 'avatar');
      if (restarts.length) setPending((s) => ({ ...s, ...Object.fromEntries(restarts.map((id) => [id, !up.current])) }));
      return true;
    });
  };
  const set = (id: string, v: SettingValue, quiet?: boolean): Promise<boolean> => {
    const label = n.rows[id]?.label ?? id;
    const was = (k: string) => n.saved[k] ?? n.rows[k]!.default;
    const old = was(id);
    // The shell writes a tier's rows with it; undoing the tier sends them back with it, as one save.
    const back = () =>
      id === QUALITY
        ? void save(Object.fromEntries([id, ...TIER_ROWS.filter((k) => n.rows[k])].map((k) => [k, was(k)])), t('character.saveFailed', { label }))
        : void set(id, old);
    const undo = () => (now.current?.saved[id] === v ? back() : toast(t('character.changedAgain', { label })));
    const say: PushToast = (message, o) => (o?.severity ? toast(message, o) : toast(message, { action: { label: t('common:actions.undo'), onClick: undo } }));
    return save({ [id]: v }, t('character.saveFailed', { label }), quiet, say);
  };
  const changed = ids.filter((id) => isChanged(n, id));
  if (changed.includes('scn.mode') && n.rows['scn.id']) changed.push('scn.id');
  reset.current = () => void save(Object.fromEntries(changed.map((id) => [id, n.rows[id]!.default])), t('character.resetFailed'));

  return (
    <>
      {offline && (
        <PowerState state="unlinked" mode="block" title={t('character.desktopOperator')} reason={t('character.offline')} action={{ label: t('character.restartProcess'), onClick: restart }}>
          {null}
        </PowerState>
      )}
      <SettingRows
        lead={tab === 'render' && avatar ? <SizeRow toast={toast} offline={offline} /> : undefined}
        load={tab === 'render' && avatar ? <RenderLoad cap={Number(n.saved['rnd.fps'])} reloading={Object.keys(pending).length > 0} /> : undefined}
        n={n}
        tab={tab}
        set={set}
        setMany={(changes, label) => save(changes, t('character.saveFailed', { label }))}
        pending={new Set(Object.keys(pending))}
        failed={failed}
        offline={offline}
        toast={toast}
      />
    </>
  );
}
