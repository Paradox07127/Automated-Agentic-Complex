import { useQueryClient } from '@tanstack/react-query';
import { appNow } from '../../bridge/clock';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type PickedHandle, type SettingValue } from '../../bridge';
import { saveRefused } from '../../domain/errorText';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { writeSettings } from '../../data/settings';
import type { Severity } from '../../domain';
import type { WireRuntimePublic } from '../../domain/wire';
import type { ConfirmSpec } from '../../shell/feedback';
import type { WireCapabilities } from '../diag/wire';
import i18next from '../../i18n';
import { failure, saveModels, saveRuntime } from './api';
import { modelsBody, modelVals, runtimeBody, runtimeVals, targetOf, type Handles, type Target, type Vals } from './fields';
import type { Native } from './native';
import { DELETE_WHAT, labelOf, rowOf } from './registry';
import type { WireModelSettings } from './wire';

export interface ToastSpec {
  message: string;
  severity?: Severity;
  action?: { label: string; onClick: () => void };
}

/** What the model writes against: the native schema and the last agentd reads; `merge` folds a write's reply into the read. */
export interface Sources {
  native?: Native | null;
  runtime?: WireRuntimePublic | null;
  models?: WireModelSettings | null;
  merge?: (target: Target, reply: unknown) => void;
  reload?: (target: Target) => void;
  /** When the running agentd started (epoch ms): changes saved before it already apply. */
  agentdStartedAt?: number | null;
  /** No row shows the saved mark: each change says so with 撤销. */
  everyUndo?: boolean;
}

/** The one danger-confirm wording for switching off a schema row marked destructive; `count` is undefined while counting, null when unknown. */
function deleteConfirm(id: string, onConfirm: ConfirmSpec['onConfirm'], count?: number | null): ConfirmSpec {
  const what = DELETE_WHAT[id] ?? i18next.t('settings:deleteWhat.default');
  const note = count === undefined ? i18next.t('settings:deleteConfirm.counting', { what }) : count === null ? i18next.t('settings:deleteConfirm.unknown', { what })
    : i18next.t('settings:deleteConfirm.counted', { what, count });
  return {
    title: i18next.t('settings:deleteConfirm.title', { label: labelOf(id) }),
    danger: true,
    alarm: i18next.t('settings:deleteConfirm.warning'),
    note,
    confirmLabel: i18next.t('settings:deleteConfirm.confirm'),
    onConfirm,
  };
}

const VOICE_PLUGIN = 'plugins.voice';

interface Saved { saved: boolean; notApplied: boolean; changed: Vals }
const NO_VALUES: Vals = {};

/** When each row that restarts the backend was last saved, until a newer agentd runs; 设置 and 功能 read one record. */
let restartingRows: Readonly<Record<string, number>> = {};
const NONE: typeof restartingRows = {};

export function useSettingsModel(src: Sources = {}) {
  const bridge = getBridge();
  const qc = useQueryClient();
  const [vals, setVals] = useState<Vals>(() => ({
    ...src.native?.saved,
    ...(src.runtime && runtimeVals(src.runtime)),
    ...(src.models && modelVals(src.models)),
  }));
  const [pending, setPending] = useState(restartingRows);
  const rt = useRuntimeSnapshot();
  const [reloading, setReloading] = useState<Readonly<Record<string, boolean>>>({});
  const [ok, setOk] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const s = useRef(src);
  s.current = src;
  const now = useRef(vals);
  now.current = vals;

  useEffect(() => void (src.native && setVals((v) => ({ ...v, ...src.native?.saved }))), [src.native]);
  useEffect(() => void (src.runtime && setVals((v) => ({ ...v, ...runtimeVals(src.runtime as WireRuntimePublic) }))), [src.runtime]);
  useEffect(() => void (src.models && setVals((v) => ({ ...v, ...modelVals(src.models as WireModelSettings) }))), [src.models]);
  useEffect(() => {
    const started = src.agentdStartedAt;
    if (started == null) return;
    setPending((p) => (Object.values(p).some((at) => at < started) ? Object.fromEntries(Object.entries(p).filter(([, at]) => at >= started)) : p));
  }, [src.agentdStartedAt]);
  useEffect(() => void (restartingRows = pending), [pending]);

  const avatar = rt?.processes.avatar.state;
  const drawn = useRef(true);
  drawn.current = avatar === undefined || avatar === 'running';
  useEffect(() => {
    if (avatar === undefined) return;
    setReloading((was) => (avatar === 'running' ? Object.fromEntries(Object.entries(was).filter(([, left]) => !left)) : Object.fromEntries(Object.keys(was).map((id) => [id, true]))));
  }, [avatar]);

  // The compatible API's address last shown and, once it moved while agentd held the key, that agentd start, or 'gone' once a read says the key was dropped.
  const [llmKey, setLlmKey] = useState<{ endpoint: string; moved: { at: number | null } | 'gone' | null } | null>(null);
  const llmEndpoint = useCallback((endpoint: string) => {
    const held = s.current.models?.backends.compatible?.has_key === true;
    setLlmKey((k) => (k?.endpoint === endpoint ? k : { endpoint, moved: k && held ? { at: s.current.agentdStartedAt ?? null } : null }));
  }, []);
  useEffect(() => {
    const held = src.models?.backends.compatible?.has_key === true;
    setLlmKey((k) => (k && (k.moved === 'gone' ? held : k.moved && !held) ? { ...k, moved: held ? null : 'gone' } : k));
  }, [src.models]);
  // agentd drops the key at its first start after the move, so the key is read again once a newer agentd runs.
  const llmMoved = llmKey?.moved;
  useEffect(() => {
    if (llmMoved && llmMoved !== 'gone' && src.agentdStartedAt !== llmMoved.at) s.current.reload?.('models');
  }, [llmMoved, src.agentdStartedAt]);

  const value = useCallback((id: string): SettingValue | undefined => vals[id], [vals]);

  /** Shows 已保存 on the row that holds `id`. */
  const flash = useCallback((id: string) => {
    const row = id.startsWith('route_') ? 'routes' : rowOf(id);
    setOk(row);
    window.setTimeout(() => setOk((o) => (o === row ? null : o)), 1200);
  }, []);

  /** config.json through the shell. `notApplied`: saved, but a live effect did not take, and its warning is on screen. */
  const saveNative = useCallback(
    async (changes: Vals, what: string): Promise<Saved> => {
          const failed = { saved: false, notApplied: false, changed: NO_VALUES };
      const before = now.current;
      const rows = s.current.native?.rows ?? {};
      const restart = Object.keys(changes).filter((id) => rows[id]?.restart === 'backend');
      let res;
      try {
        res = await writeSettings(qc, changes);
      } catch {
        setToast({ message: i18next.t('settings:model.notSaved', { what, reason: i18next.t('settings:api.noNative') }), severity: 'danger' });
        return failed;
      }
      if (res.error) {
        setToast({ message: i18next.t('settings:model.notSaved', { what, reason: saveRefused(res) }), severity: 'danger' });
        return failed;
      }
      const changed = Object.fromEntries(Object.entries(res.values).filter(([id, v]) => before[id] !== v));
      setVals((v) => ({ ...v, ...changes, ...res.values }));
      const redraws = Object.keys(changed).filter((id) => rows[id]?.restart === 'avatar');
      if (redraws.length) setReloading((r) => ({ ...r, ...Object.fromEntries(redraws.map((id) => [id, !drawn.current])) }));
      if (restart.length) setPending((p) => ({ ...p, ...Object.fromEntries(restart.map((id) => [id, appNow()])) }));
      if (res.notApplied.length) setToast({ message: i18next.t('settings:model.savedNeedsRestart', { list: res.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), severity: 'warning' });
      return { saved: true, notApplied: res.notApplied.length > 0, changed };
    },
    [qc],
  );

  // `routes` and the prices are sent whole over the last reply, so each save waits for the one before.
  const agentdSaves = useRef<Promise<unknown>>(Promise.resolve());
  /** agentd: one request per target. */
  const saveAgentd = useCallback((changes: Vals, what: string, handles?: Handles): Promise<boolean> => {
    const by: Partial<Record<Target, Vals>> = {};
    for (const [id, v] of Object.entries(changes)) {
      const t = targetOf(id);
      if (t) by[t] = { ...by[t], [id]: v };
    }
    const refuse = (reason: string) => {
      setToast({ message: i18next.t('settings:model.notSaved', { what, reason }), severity: 'danger' });
      return false;
    };
    const send = async () => {
      try {
        if (by.runtime) {
          if (!s.current.runtime) return refuse(i18next.t('settings:model.noRuntime'));
          const reply = await saveRuntime(runtimeBody(s.current.runtime, by.runtime, handles));
          s.current = { ...s.current, runtime: reply };
          s.current.merge?.('runtime', reply);
          setVals((v) => ({ ...v, ...runtimeVals(reply) }));
        }
        if (by.models) {
          if (!s.current.models) return refuse(i18next.t('settings:model.noModels'));
          const reply = await saveModels(modelsBody(s.current.models, by.models));
          s.current = { ...s.current, models: reply };
          s.current.merge?.('models', reply);
          setVals((v) => ({ ...v, ...modelVals(reply) }));
        }
      } catch (e) {
        const f = failure(e);
        if (f.conflict) (Object.keys(by) as Target[]).forEach((t) => s.current.reload?.(t));
        return refuse(f.text);
      }
      return true;
    };
    const saved = agentdSaves.current.then(send);
    agentdSaves.current = saved;
    return saved;
  }, []);

  const commit = useCallback(
    async (changes: Vals, what: string): Promise<Saved> =>
      Object.keys(changes).every((id) => targetOf(id)) ? { saved: await saveAgentd(changes, what), notApplied: false, changed: NO_VALUES } : saveNative(changes, what),
    [saveAgentd, saveNative],
  );
  const save = useCallback(async (changes: Vals, what: string) => (await commit(changes, what)).saved, [commit]);

  // Values sent and not yet answered: `vals` still holds the one before them.
  const writing = useRef<Vals>({});
  /** Writes one setting, its row's mark says so; `extra`: values saved with it. Where a save changed several rows its notice undoes all of them. Resolves whether it was saved. */
  const set = useCallback(
    (id: string, v: SettingValue, extra: Vals = {}): void | Promise<boolean> => {
      const { native, everyUndo } = s.current;
      const at = now.current;
      const old = id in writing.current ? writing.current[id] : at[id];
      // Picking the option already chosen still fires onChange.
      if (v === old) return;
      const all: Vals = { ...extra, [id]: v };
      const write = async (): Promise<boolean> => {
        const before = now.current;
        writing.current[id] = v;
        const r = await commit(all, labelOf(id)).finally(() => {
          if (writing.current[id] === v) delete writing.current[id];
        });
        if (!r.saved) return false;
        flash(id);
        const others = Object.keys({ ...extra, ...r.changed }).filter((k) => k !== id);
        // The warning that it did not take stays on screen.
        if (!r.notApplied && (everyUndo || others.length > 0)) {
          setToast({ message: i18next.t('settings:model.changed', { label: labelOf(id) }), action: { label: i18next.t('common:actions.undo'), onClick: () => void set(id, old ?? null, Object.fromEntries(others.map((k) => [k, before[k] ?? null]))) } });
        }
        return true;
      };
      // A destructive switch going off, itself or saved with this one, asks first under its own name.
      const gone = Object.keys(all).find((k) => native?.rows[k]?.destructive && at[k] === true && all[k] === false);
      if (gone) {
        const onConfirm = async () => void (await write());
        const asking = deleteConfirm(gone, onConfirm);
        setConfirm(asking);
        // The count fills in when it arrives; a failed preview never blocks the switch.
        void bridge.settings.previewDestructive(gone).then(
          (p) => p.total,
          () => null,
        ).then((count) => setConfirm((c) => (c === asking ? deleteConfirm(gone, onConfirm, count) : c)));
        return;
      }
      // agentd lists the GPUs at the first such ask, and says so first where her voice would be slow.
      if (all[VOICE_PLUGIN] === true && at[VOICE_PLUGIN] !== true) {
        return bridge.agentd.request<WireCapabilities>('GET', '/capabilities?voice_speed=1').then(
          (r) => r.status === 200 && r.body?.voice_slow === true,
          () => false,
        ).then((slow) => {
          if (!slow) return write();
          return new Promise<boolean>((resolve) =>
            setConfirm({ title: i18next.t('settings:voiceSlow.title'), note: i18next.t('settings:voiceSlow.note'), confirmLabel: i18next.t('settings:voiceSlow.confirm'), onConfirm: async () => resolve(await write()), onCancel: () => resolve(false) }),
          );
        });
      }
      return write();
    },
    [bridge, commit, flash],
  );

  /** Saves a picked file or folder: the handle goes into the request, its name onto the screen. */
  const setHandle = useCallback(async (id: string, h: PickedHandle) => {
    if (await saveAgentd({ [id]: h.displayName }, labelOf(id), { [id]: h })) flash(id);
  }, [saveAgentd, flash]);

  /** 恢复默认: the schema defaults of these rows. */
  const resetTo = useCallback(
    async (defaults: Vals): Promise<boolean> => {
      const changes = Object.fromEntries(Object.entries(defaults).filter(([id, v]) => vals[id] !== v));
      return Object.keys(changes).length === 0 || (await saveNative(changes, i18next.t('settings:model.defaults'))).saved;
    },
    [vals, saveNative],
  );

  return {
    vals,
    // A restart that failed is under way for nothing.
    pending: rt?.processes.agentd.state === 'failed' ? NONE : pending,
    /** Saved rows that restart the renderer, true once she has left `running` since; her next `running` drops those. */
    reloading,
    ok,
    confirm,
    toast,
    value,
    set,
    flash,
    setHandle,
    save,
    resetTo,
    llmKeyCleared: llmMoved === 'gone',
    llmEndpoint,
    setVals,
    ask: setConfirm,
    notify: setToast,
  };
}

export type SettingsModel = ReturnType<typeof useSettingsModel>;
