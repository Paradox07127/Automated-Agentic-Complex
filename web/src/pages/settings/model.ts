import { appNow } from '../../bridge/clock';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getBridge, type PickedHandle, type SettingValue } from '../../bridge';
import { saveRefused } from '../../bridge/settings';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import type { Severity } from '../../domain';
import type { WireRuntimePublic } from '../../domain/wire';
import type { WireCapabilities } from '../diag/wire';
import { HTML_LANG } from '../../../../protocol/i18n/language.mts';
import i18next, { language } from '../../i18n';
import { failure, saveModels, saveRuntime } from './api';
import { modelsBody, modelVals, runtimeBody, runtimeVals, targetOf, type Handles, type Target, type Vals } from './fields';
import type { Native } from './native';
import { DELETE_WHAT, labelOf } from './registry';
import type { WireModelSettings } from './wire';

/** One confirm dialog; danger ones open with focus on cancel. */
export interface ConfirmSpec {
  title: string;
  note?: ReactNode;
  warning?: string;
  list?: string[];
  danger?: boolean;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
}

export interface ToastSpec {
  message: string;
  severity?: Severity;
  action?: { label: string; onClick: () => void };
  persistent?: boolean;
}

export interface ModelInit {
  confirm?: ConfirmSpec;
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
}

/** The one danger-confirm wording for switching off a schema row marked destructive; `count` is undefined while counting, null when unknown. */
function deleteConfirm(id: string, onConfirm: ConfirmSpec['onConfirm'], count?: number | null): ConfirmSpec {
  const what = DELETE_WHAT[id] ?? i18next.t('settings:deleteWhat.default');
  const note = count === undefined ? i18next.t('settings:deleteConfirm.counting', { what }) : count === null ? i18next.t('settings:deleteConfirm.unknown', { what })
    : i18next.t('settings:deleteConfirm.counted', { what, count });
  return {
    title: i18next.t('settings:deleteConfirm.title', { label: labelOf(id) }),
    danger: true,
    warning: i18next.t('settings:deleteConfirm.warning'),
    note,
    confirmLabel: i18next.t('settings:deleteConfirm.confirm'),
    onConfirm,
  };
}

const VOICE_PLUGIN = 'plugins.voice';

/** When each row that restarts the backend was last saved, until a newer agentd runs; 设置 and 功能 read one record. */
let restartingRows: Readonly<Record<string, number>> = {};
const NONE: typeof restartingRows = {};

export function useSettingsModel(init: ModelInit = {}, src: Sources = {}) {
  const bridge = getBridge();
  const [vals, setVals] = useState<Vals>(() => ({
    ...src.native?.saved,
    ...(src.runtime && runtimeVals(src.runtime)),
    ...(src.models && modelVals(src.models)),
  }));
  const [pending, setPending] = useState(restartingRows);
  const [rt] = useRuntimeSnapshot();
  const [ok, setOk] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(init.confirm ?? null);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const [restarting, setRestarting] = useState(false);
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

  const flash = useCallback((id: string) => {
    setOk(id);
    window.setTimeout(() => setOk((o) => (o === id ? null : o)), 1200);
  }, []);

  /** config.json through the shell. `notApplied`: saved, but a live effect did not take, and its warning is on screen. */
  const saveNative = useCallback(
    async (changes: Vals, what: string): Promise<{ saved: boolean; notApplied: boolean }> => {
      const failed = { saved: false, notApplied: false };
      const rows = s.current.native?.rows ?? {};
      const restart = Object.keys(changes).filter((id) => rows[id]?.restart === 'backend');
      let res;
      try {
        res = await bridge.settings.save(changes);
      } catch {
        setToast({ message: i18next.t('settings:model.notSaved', { what, reason: i18next.t('settings:api.noNative') }), severity: 'danger', persistent: true });
        return failed;
      }
      if (res.error) {
        setToast({ message: i18next.t('settings:model.notSaved', { what, reason: saveRefused(res.error) }), severity: 'danger', persistent: true });
        return failed;
      }
      setVals((v) => ({ ...v, ...changes }));
      if (restart.length) setPending((p) => ({ ...p, ...Object.fromEntries(restart.map((id) => [id, appNow()])) }));
      if (res.notApplied.length) setToast({ message: i18next.t('settings:model.savedNeedsRestart', { list: res.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), severity: 'warning', persistent: true });
      return { saved: true, notApplied: res.notApplied.length > 0 };
    },
    [bridge],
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
      setToast({ message: i18next.t('settings:model.notSaved', { what, reason }), severity: 'danger', persistent: true });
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
    async (changes: Vals, what: string) =>
      Object.keys(changes).every((id) => targetOf(id)) ? { saved: await saveAgentd(changes, what), notApplied: false } : saveNative(changes, what),
    [saveAgentd, saveNative],
  );
  const save = useCallback(async (changes: Vals, what: string) => (await commit(changes, what)).saved, [commit]);

  // 撤销 goes through `set`, which asks before a destructive switch goes off.
  const setLatest = useRef<(id: string, v: SettingValue, extra?: Vals) => void>(() => {});
  // Values `write` sent and not yet answered: `vals` still holds the one before them.
  const writing = useRef<Vals>({});
  const write = useCallback(
    async (id: string, v: SettingValue, old: SettingValue | undefined, extra?: Vals): Promise<boolean> => {
      // What 撤销 puts back for the values saved with it.
      const extraOld = extra && Object.fromEntries(Object.keys(extra).map((k) => [k, now.current[k] ?? null]));
      writing.current[id] = v;
      const r = await commit({ ...extra, [id]: v }, labelOf(id)).finally(() => {
        if (writing.current[id] === v) delete writing.current[id];
      });
      if (!r.saved) return false;
      flash(id);
      // The warning that it did not take stays on screen.
      if (r.notApplied) return true;
      const undo = () => {
        if (now.current[id] === v) setLatest.current(id, old ?? null, extraOld);
        else setToast({ message: i18next.t('settings:model.undoStale', { label: labelOf(id) }) });
      };
      const show = () => setToast({ message: i18next.t('settings:model.changed', { label: labelOf(id) }), action: { label: i18next.t('common:actions.undo'), onClick: undo } });
      // A new display language: the shell has set `<html lang>`, and the text switches once its tables have loaded.
      if (document.documentElement.lang !== HTML_LANG[language()]) {
        const switched = () => {
          i18next.off('languageChanged', switched);
          show();
        };
        i18next.on('languageChanged', switched);
      } else show();
      return true;
    },
    [commit, flash],
  );

  /** Writes one setting; `extra`: values saved with it and undone with it. Resolves whether it was saved. */
  const set = useCallback(
    (id: string, v: SettingValue, extra?: Vals): void | Promise<boolean> => {
      const old = id in writing.current ? writing.current[id] : vals[id];
      // Picking the option already chosen still fires onChange.
      if (v === old) return;
      const all: Vals = { ...extra, [id]: v };
      // A destructive switch going off, itself or saved with this one, asks first under its own name.
      const gone = Object.keys(all).find((k) => s.current.native?.rows[k]?.destructive && vals[k] === true && all[k] === false);
      if (gone) {
        const onConfirm = async () => void (await write(id, v, old, extra));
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
      if (all[VOICE_PLUGIN] === true && vals[VOICE_PLUGIN] !== true) {
        return bridge.agentd.request<WireCapabilities>('GET', '/capabilities?voice_speed=1').then(
          (r) => r.status === 200 && r.body?.voice_slow === true,
          () => false,
        ).then((slow) => {
          if (!slow) return write(id, v, old, extra);
          return new Promise<boolean>((resolve) =>
            setConfirm({ title: i18next.t('settings:voiceSlow.title'), note: i18next.t('settings:voiceSlow.note'), confirmLabel: i18next.t('settings:voiceSlow.confirm'), onConfirm: async () => resolve(await write(id, v, old, extra)), onCancel: () => resolve(false) }),
          );
        });
      }
      return write(id, v, old, extra);
    },
    [bridge, vals, write],
  );
  setLatest.current = set;

  /** Saves a picked file or folder: the handle goes into the request, its name onto the screen. */
  const setHandle = useCallback(async (id: string, h: PickedHandle) => {
    if (!(await saveAgentd({ [id]: h.displayName }, labelOf(id), { [id]: h }))) return;
    flash(id);
    setToast({ message: i18next.t('settings:model.changed', { label: labelOf(id) }) });
  }, [saveAgentd, flash]);

  /** True once the shell took the restart; `pending` empties when a newer agentd's start time arrives (`agentdStartedAt`). */
  const restartBackend = useCallback(async (): Promise<boolean> => {
    setRestarting(true);
    try {
      await bridge.supervisor.restart('agentd');
    } catch {
      setToast({ message: i18next.t('settings:model.restartFailed'), severity: 'danger', persistent: true });
      return false;
    } finally {
      setRestarting(false);
    }
    setToast({ message: i18next.t('settings:model.restarting'), severity: 'success' });
    return true;
  }, [bridge]);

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
    ok,
    confirm,
    toast,
    restarting,
    value,
    set,
    setHandle,
    save,
    restartBackend,
    resetTo,
    llmKeyCleared: llmMoved === 'gone',
    llmEndpoint,
    setVals,
    ask: setConfirm,
    notify: setToast,
  };
}

export type SettingsModel = ReturnType<typeof useSettingsModel>;
