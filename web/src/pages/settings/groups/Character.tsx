import { useContext, useEffect, useRef, useState } from 'react';
import { getBridge, type SettingValue } from '../../../bridge';
import { RUNTIME_DOWN, useHostCharacter } from '../../../features/character/useHostCharacter';
import { toast, type PushToast } from '../../../shell/toast';
import { Btn, ErrBar, Skel, Slider, SRow } from '../../../ui';
import { PowerState } from '../../../ui/game';
import type { Toast } from '../../../features/character/feedback';
import { LIGHT_PAD, type CharTab } from '../../character/sections';
import { isChanged, SettingRows, tabRows } from '../../character/SettingRows';
import { readFail, saveSettings, useCharSettings } from '../../character/settings';
import { useLook } from '../../character/useLook';
import { SettingsCtx } from '../ctx';
import { SetSection } from '../SetSection';
import styles from './Character.module.css';

const QUALITY = 'rnd.quality';
const TIER_ROWS = ['rnd.aa', 'rnd.shadow', 'rnd.sharpen'];

/** 画面's 大小: her size on the desktop, sent as the slider moves; only the newest request rolls back when it fails. Held while she
 *  is not running: the size goes to the running renderer only, and she comes back at the size she last reported. */
export function SizeSection({ toast, offline }: { toast: Toast; offline: boolean }) {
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
        toast(`调整缩放未能完成：${code === 'not_implemented' ? '当前版本暂不支持此功能' : '角色渲染进程无响应'}`, { severity: 'danger' });
      });
  };
  return (
    <SetSection title="大小">
      <SRow
        id="look-scale"
        title="缩放"
        data-size-row=""
        control={<Slider label="大小" min={50} max={200} step={5} value={look.scale} defaultValue={100} unit="%" disabled={offline} onChange={setSize} />}
      />
    </SetSection>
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

/** One group: how many rows are changed and 恢复本页默认, then its sections; each row saves at once through settings.save, which the
 *  desktop character takes live, and a changed row's ↺ puts its default back. */
export function CharGroup({ tab }: { tab: CharTab }) {
  const { q, merge } = useCharSettings();
  const item = useContext(SettingsCtx)?.item ?? null;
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
    // 主光水平 and 主光俯仰 share the light pad's row.
    const id = item === LIGHT_PAD.pitch ? LIGHT_PAD.yaw : item;
    if (loaded && id) document.getElementById(`set-${id}`)?.scrollIntoView?.({ block: 'center' });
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

  if (q.isError) return <ErrBar message={`未能读取设置：${readFail(q.error)}`} onRetry={() => void q.refetch()} />;
  if (!n) return <Skel rows={8} />;
  const ids = tabRows(n, tab);
  if (ids.length === 0) return <div className={styles.none}>当前无可用设置项</div>;

  const restart = () =>
    void getBridge()
      .supervisor.restart('avatar')
      .then(
        () => toast('正在重启角色进程…'),
        () => toast('未能重启角色进程：角色渲染进程无响应', { severity: 'danger' }),
      );
  // `quiet`: a slider value sent mid-drag; the released value is saved again with its toast, a failure stays on the row.
  const save = (changes: Record<string, SettingValue>, fail: string, quiet = false, say: PushToast = toast) => {
    const ids = Object.keys(changes);
    const k = ++sent.current;
    const onRow = (message: string) => setFailed((f) => ({ ...f, ...Object.fromEntries(ids.map((id) => [id, message])) }));
    setSaving((c) => c + 1);
    return saveSettings(changes, { ok: '已保存', fail }, n.rows, quiet ? (message, o) => o?.severity === 'danger' && onRow(message) : say).then((ok) => {
      setSaving((c) => c - 1);
      if (!ok) return false;
      setFailed((f) => Object.fromEntries(Object.entries(f).filter(([id]) => !ids.includes(id))));
      const fresh = ids.filter((id) => k > (merged.current[id] ?? 0));
      for (const id of fresh) merged.current[id] = k;
      merge(Object.fromEntries(fresh.map((id) => [id, changes[id]!])));
      const restarts = ids.filter((id) => n.rows[id]?.restart === 'avatar');
      if (restarts.length) setPending((s) => ({ ...s, ...Object.fromEntries(restarts.map((id) => [id, !up.current])) }));
      return true;
    });
  };
  const set = (id: string, v: SettingValue, quiet?: boolean): Promise<boolean> => {
    const label = n.rows[id]?.label ?? id;
    const was = (k: string) => n.saved[k] ?? n.rows[k]!.default;
    const old = was(id);
    // The shell writes a tier's three rows with it; undoing the tier sends them back with it, as one save.
    const back = () =>
      id === QUALITY
        ? void save(Object.fromEntries([id, ...TIER_ROWS.filter((k) => n.rows[k])].map((k) => [k, was(k)])), `未能保存「${label}」`)
        : void set(id, old);
    const undo = () => (now.current?.saved[id] === v ? back() : toast(`「${label}」已经又改过，没有撤销`));
    const say: PushToast = (message, o) => (o?.severity ? toast(message, o) : toast(message, { action: { label: '撤销', onClick: undo } }));
    return save({ [id]: v }, `未能保存「${label}」`, quiet, say);
  };
  const changed = ids.filter((id) => isChanged(n, id));
  const reset = () => save(Object.fromEntries(changed.map((id) => [id, n.rows[id]!.default])), '未能恢复本页默认设置');

  return (
    <>
      {offline && (
        <PowerState state="unlinked" mode="block" title="桌面角色" reason="角色进程未运行，修改将在重启角色进程后生效" action={{ label: '重启角色进程', onClick: restart }}>
          {null}
        </PowerState>
      )}
      <div className={styles.sum}>
        <span className={styles.k}>已修改</span>
        <b className={styles.n}>{changed.length}</b>
        <span className={styles.k}>/ {ids.length} 项</span>
        <span className={styles.sp} />
        <Btn
          size="sm"
          icon="refresh"
          disabled={changed.length === 0 || saving > 0}
          disabledReason={changed.length === 0 ? '当前均为默认值' : '正在保存更改'}
          onClick={reset}
        >
          恢复本页默认
        </Btn>
      </div>
      {tab === 'render' && avatar && <SizeSection toast={toast} offline={offline} />}
      <SettingRows
        n={n}
        tab={tab}
        set={set}
        setMany={(changes) => save(changes, '未能保存「主光方向」')}
        pending={new Set(Object.keys(pending))}
        failed={failed}
        offline={offline}
        toast={toast}
      />
    </>
  );
}
