import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getBridge, type PickedHandle, type SettingValue } from '../../bridge';
import { saveRefused } from '../../bridge/settings';
import type { Severity } from '../../domain';
import type { WireRuntimePublic } from '../../domain/wire';
import type { WireCapabilities } from '../diag/wire';
import { HTML_LANG } from '../../../../protocol/i18n/language.mts';
import i18next, { language } from '../../i18n';
import { clock, failure, saveModels, saveRuntime } from './api';
import { modelsBody, modelVals, runtimeBody, runtimeVals, targetOf, type Handles, type Target, type Vals } from './fields';
import type { Native } from './native';
import { loadPendingRestart, type Pending, savePendingRestart } from './pendingRestart';
import { DELETE_WHAT, DRAFT_SECTION, labelOf } from './registry';
import { applyService, SERVICE_NAME, serviceOf, type ServiceDraft, type ServiceRejected } from './servicesDraft';
import type { WireModelSettings } from './wire';

/** One confirm dialog; danger ones open with focus on cancel. */
export interface ConfirmSpec {
  title: string;
  note?: ReactNode;
  warning?: string;
  /** What goes, one item per line, between the warning and the note. */
  list?: string[];
  danger?: boolean;
  confirmLabel: string;
  cancelLabel?: string;
  confirmWord?: string;
  onConfirm: () => void | Promise<void>;
  /** Dismissed without confirming. */
  onCancel?: () => void;
}

export interface ToastSpec {
  message: string;
  severity?: Severity;
  action?: { label: string; onClick: () => void };
  persistent?: boolean;
}

export interface ModelInit {
  vals?: Vals;
  pending?: string[];
  draft?: Vals;
  confirm?: ConfirmSpec | null;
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
export function deleteConfirm(id: string, onConfirm: ConfirmSpec['onConfirm'], count?: number | null): ConfirmSpec {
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

const VOICE_PROVIDER = 'voiceProvider';
const VOICE_PLUGIN = 'plugins.voice';

const NO_READ: Record<Target, string> = {
  get runtime() {
    return i18next.t('settings:model.noRuntime');
  },
  get models() {
    return i18next.t('settings:model.noModels');
  },
};

export function useSettingsModel(init: ModelInit = {}, src: Sources = {}) {
  const bridge = getBridge();
  const [vals, setVals] = useState<Vals>(() => ({
    ...init.vals,
    ...src.native?.saved,
    ...(src.runtime && runtimeVals(src.runtime)),
    ...(src.models && modelVals(src.models)),
  }));
  const [draft, setDraft] = useState<Vals>(() => ({ ...init.draft }));
  // A demo's own pending rows are not stored.
  const stored = useRef(init.pending === undefined);
  const [pending, setPending] = useState<Record<string, Pending>>(() =>
    init.pending ? Object.fromEntries(init.pending.map((id) => [id, { at: clock(), old: false }])) : loadPendingRestart());
  const [ok, setOk] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(init.confirm ?? null);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [applying, setApplying] = useState(false);
  const applyingNow = useRef(false);
  const sending = useRef<Vals>({});
  // Service cards' fields the last 应用 refused, by card row.
  const [rejected, setRejected] = useState<Record<string, ServiceRejected>>({});
  const timers = useRef<number[]>([]);
  const handles = useRef<Handles>({});
  const s = useRef(src);
  s.current = src;
  const now = useRef(vals);
  now.current = vals;

  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  useEffect(() => void (src.native && setVals((v) => ({ ...v, ...src.native?.saved }))), [src.native]);
  useEffect(() => void (src.runtime && setVals((v) => ({ ...v, ...runtimeVals(src.runtime as WireRuntimePublic) }))), [src.runtime]);
  useEffect(() => void (src.models && setVals((v) => ({ ...v, ...modelVals(src.models as WireModelSettings) }))), [src.models]);
  useEffect(() => {
    const started = src.agentdStartedAt;
    if (started == null) return;
    setPending((p) => (Object.values(p).some((e) => e.at < started) ? Object.fromEntries(Object.entries(p).filter(([, e]) => e.at >= started)) : p));
  }, [src.agentdStartedAt]);
  useEffect(() => {
    if (!stored.current) return;
    savePendingRestart(pending);
  }, [pending]);

  // The compatible API's address its card last showed and, once it moved while agentd held the key, the agentd start then, or
  // 'gone' once a read says the key was dropped. Kept here: 未接入 draws the card anew while the save restarts agentd.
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

  const value = useCallback((id: string): SettingValue | undefined => (id in draft ? draft[id] : vals[id]), [draft, vals]);

  const flash = useCallback((id: string) => {
    setOk(id);
    timers.current.push(window.setTimeout(() => setOk((o) => (o === id ? null : o)), 1200));
  }, []);

  /** config.json through the shell. Only a row whose own schema says `restart: backend` waits for a backend restart.
   *  `notApplied`: saved, but a live effect did not take, and its warning is on screen. */
  const saveNative = useCallback(
    async (changes: Vals, what: string): Promise<{ saved: boolean; notApplied: boolean }> => {
      const failed = { saved: false, notApplied: false };
      const rows = s.current.native?.rows ?? {};
      const restart = Object.keys(changes).filter((id) => rows[id]?.restart === 'backend');
      // Read before the save: config.json's change notice may refresh `vals` while it is out.
      const before = Object.fromEntries(restart.map((id) => [id, now.current[id] ?? rows[id]!.default]));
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
      if (restart.length)
        setPending((p) => {
          const next = { ...p };
          for (const id of restart) {
            const old = p[id]?.old ?? before[id]!;
            // Back to the value the backend runs with: nothing waits.
            if (changes[id] === old) delete next[id];
            else next[id] = { at: clock(), old };
          }
          return next;
        });
      if (res.notApplied.length) setToast({ message: i18next.t('settings:model.savedNeedsRestart', { list: res.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), severity: 'warning', persistent: true });
      return { saved: true, notApplied: res.notApplied.length > 0 };
    },
    [bridge],
  );

  /** A write took these values: they are saved, and their drafts go, each only while it still holds the value sent, with the
   *  picked file sent for it. */
  const settle = useCallback((sent: Vals, sentHandles: Handles) => {
    setVals((v) => ({ ...v, ...sent }));
    // A file picked again may bear the same name as the one sent.
    const took = Object.keys(sent).filter((id) => handles.current[id] === sentHandles[id]);
    setDraft((d) => {
      const next = { ...d };
      for (const id of took) if (next[id] === sent[id]) delete next[id];
      return next;
    });
    for (const id of took) delete handles.current[id];
  }, []);

  /** agentd: one request per target, the reply folded back into the read; each target's drafts go once it took them.
   *  `keyCleared`: a new model address dropped the key saved for the old one. */
  const saveAgentd = useCallback(async (changes: Vals, what: string): Promise<{ saved: boolean; keyCleared: boolean }> => {
    const by: Partial<Record<Target, Vals>> = {};
    for (const [id, v] of Object.entries(changes)) {
      const t = targetOf(id);
      if (t) by[t] = { ...by[t], [id]: v };
    }
    const cur = s.current;
    const sentHandles = { ...handles.current };
    let keyCleared = false;
    try {
      if (by.runtime) {
        if (!cur.runtime) throw new Error(NO_READ.runtime);
        const reply = await saveRuntime(runtimeBody(cur.runtime, by.runtime, sentHandles));
        cur.merge?.('runtime', reply);
        settle(by.runtime, sentHandles);
      }
      if (by.models) {
        if (!cur.models) throw new Error(NO_READ.models);
        const reply = await saveModels(modelsBody(cur.models, by.models));
        cur.merge?.('models', reply);
        settle(by.models, sentHandles);
        keyCleared = reply.key_cleared === true;
      }
    } catch (e) {
      const f = e instanceof Error && Object.values(NO_READ).includes(e.message) ? { text: e.message, conflict: false } : failure(e);
      if (f.conflict) (Object.keys(by) as Target[]).forEach((t) => cur.reload?.(t));
      setToast({ message: i18next.t('settings:model.notSaved', { what, reason: f.text }), severity: 'danger', persistent: true });
      return { saved: false, keyCleared: false };
    }
    return { saved: true, keyCleared };
  }, [settle]);

  const commit = useCallback(
    async (changes: Vals, what: string) =>
      Object.keys(changes).every((id) => targetOf(id)) ? { saved: (await saveAgentd(changes, what)).saved, notApplied: false } : saveNative(changes, what),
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

  /** Writes one setting: drafts stay local, a destructive switch going off asks first. `extra`: values saved with it, undone without it.
   *  A write sent at once, or 语音 on after its slow-voice ask, resolves false when it was not saved. */
  const set = useCallback(
    (id: string, v: SettingValue, extra?: Vals): void | Promise<boolean> => {
      if (DRAFT_SECTION[id]) {
        // A row 应用 is sending stays a draft: settle drops it if it holds the value taken, a failed save keeps it.
        const held = id in sending.current;
        setDraft((d) => {
          const next = { ...d };
          if (v === vals[id] && !held) delete next[id];
          else next[id] = v;
          return next;
        });
        return;
      }
      const old = id in writing.current ? writing.current[id] : vals[id];
      // Picking the option already chosen still fires onChange.
      if (v === old) return;
      const all: Vals = { ...extra, [id]: v };
      // A destructive switch going off, itself or saved with this one, asks first under its own name.
      const gone = Object.keys(all).find((k) => s.current.native?.rows[k]?.destructive && vals[k] === true && all[k] === false);
      if (gone) {
        const onConfirm = async () => {
          if (await bridge.settings.confirmDestructive(gone)) await write(id, v, old, extra);
        };
        const asking = deleteConfirm(gone, onConfirm);
        setConfirm(asking);
        // The count fills in when it arrives; a failed preview never blocks the switch.
        void bridge.settings.previewDestructive(gone).then(
          (p) => p.total,
          () => null,
        ).then((count) => setConfirm((c) => (c === asking ? deleteConfirm(gone, onConfirm, count) : c)));
        return;
      }
      // 语音 turned on, itself or saved with this one, where agentd says her voice would be slow (it lists the GPUs at the first
      // such ask): it says so first.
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

  /** A picked file for a draft row: the handle goes into the request, its name onto the screen. */
  const setHandle = useCallback((id: string, h: PickedHandle) => {
    handles.current[id] = h;
    // Drafted even under the name it already shows: it may be another file of that name.
    setDraft((d) => ({ ...d, [id]: h.displayName }));
  }, []);

  /** Saves every draft at once (the bottom「未应用 N 项」bar): agentd's first, then config.json, then each service card's;
   *  a failed target keeps its drafts. Edits made while it runs stay drafts; a second call meanwhile does nothing. True when none of the sent is left. */
  const applyAll = useCallback(async (): Promise<boolean> => {
    const sent = draft;
    const n = Object.keys(sent).length;
    if (n === 0) return true;
    if (applyingNow.current) return false;
    applyingNow.current = true;
    sending.current = sent;
    setApplying(true);
    try {
      const agentd = Object.fromEntries(Object.entries(sent).filter(([id]) => targetOf(id)));
      const notes: ToastSpec[] = [];
      if (Object.keys(agentd).length) {
        const res = await saveAgentd(agentd, i18next.t('settings:model.nChanges', { count: n }));
        if (!res.saved) return false;
        if (res.keyCleared) notes.push({ message: i18next.t('settings:model.keyCleared'), severity: 'warning', persistent: true });
      }
      // A config.json row drafted with them (e.g. plugins.harness_bridge) is saved only once agentd took the kernel it serves.
      const native = Object.fromEntries(Object.entries(sent).filter(([id]) => !targetOf(id) && !serviceOf(id) && id !== VOICE_PROVIDER));
      let nativeNotApplied = false;
      if (Object.keys(native).length) {
        const res = await saveNative(native, i18next.t('settings:model.nChanges', { count: n }));
        if (!res.saved) return false;
        nativeNotApplied = res.notApplied;
        settle(native, {});
      }
      let left = 0;
      const refused: Record<string, ServiceRejected> = {};
      for (const [row, v] of Object.entries(sent)) {
        const id = serviceOf(row);
        if (!id) continue;
        const r = await applyService(id, JSON.parse(String(v)) as ServiceDraft);
        if (r.ok) {
          setVals((x) => ({ ...x, [row]: JSON.stringify(r.record) }));
          setDraft((d) => {
            if (d[row] !== v) return d;
            const { [row]: _sent, ...rest } = d;
            return rest;
          });
          if (r.tokenCleared) {
            const message = r.record.mode === 'off' ? i18next.t('settings:services.tokenRemoved', { name: SERVICE_NAME[id] }) : i18next.t('settings:services.tokenCleared');
            notes.push({ message, severity: 'warning', persistent: true });
          }
          continue;
        }
        left += 1;
        if (r.rejected) refused[row] = r.rejected;
        if (r.message) notes.push({ message: r.message, severity: 'danger', persistent: true });
      }
      // A voice interface drafted with its service's record is saved only once every record was taken.
      let voiceRefused = false;
      if (VOICE_PROVIDER in sent) {
        const res = left === 0 ? await saveNative({ [VOICE_PROVIDER]: sent[VOICE_PROVIDER]! }, labelOf(VOICE_PROVIDER)) : null;
        if (res?.saved) {
          nativeNotApplied ||= res.notApplied;
          settle({ [VOICE_PROVIDER]: sent[VOICE_PROVIDER]! }, {});
        } else {
          left += 1;
          voiceRefused = res !== null;
        }
      }
      setRejected(refused);
      const done = n - left;
      // saveNative's own notice says why the voice interface was not saved; the cards' notes go above it.
      if (voiceRefused) {
        if (notes.length) setToast((t) => t && { ...t, message: [...notes.map((x) => x.message), t.message].join('\n') });
        return false;
      }
      const danger = notes.some((x) => x.severity === 'danger');
      if (notes.length) setToast({ message: notes.map((x) => x.message).join('\n'), severity: danger ? 'danger' : 'warning', persistent: true });
      else if (!nativeNotApplied) setToast(done ? { message: i18next.t('settings:model.applied', { count: done }), severity: 'success' } : null);
      return left === 0;
    } finally {
      applyingNow.current = false;
      sending.current = {};
      setApplying(false);
    }
  }, [saveAgentd, saveNative, settle, draft]);

  const revertAll = useCallback(() => {
    handles.current = {};
    setDraft({});
    setRejected({});
  }, []);

  /** True once the shell took the restart; the waiting rows go when a newer agentd's start time arrives (`agentdStartedAt`). */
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

  /** 恢复默认: the schema defaults of these rows, consent logged for each destructive one that goes off. */
  const resetTo = useCallback(
    async (defaults: Vals): Promise<boolean> => {
      const changes = Object.fromEntries(Object.entries(defaults).filter(([id, v]) => vals[id] !== v));
      for (const id of Object.keys(changes)) {
        if (s.current.native?.rows[id]?.destructive && vals[id] === true && !(await bridge.settings.confirmDestructive(id))) return false;
      }
      return Object.keys(changes).length === 0 || (await saveNative(changes, i18next.t('settings:model.defaults'))).saved;
    },
    [bridge, vals, saveNative],
  );

  return {
    vals,
    draft,
    pending,
    ok,
    confirm,
    toast,
    restarting,
    applying,
    rejected,
    value,
    set,
    setHandle,
    save,
    applyAll,
    revertAll,
    restartBackend,
    resetTo,
    llmKeyCleared: llmMoved === 'gone',
    llmEndpoint,
    setVals,
    setDraft,
    ask: setConfirm,
    notify: setToast,
  };
}

export type SettingsModel = ReturnType<typeof useSettingsModel>;
