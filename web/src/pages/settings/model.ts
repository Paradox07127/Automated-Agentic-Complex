import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type PickedHandle, type SettingValue } from '../../bridge';
import { isConflict, saveRefused, shellReason } from '../../domain/errorText';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { writeSettings } from '../../data/settings';
import type { Severity } from '../../domain';
import type { WireRuntimePublic } from '../../domain/wire';
import type { ConfirmSpec } from '../../shell/feedback';
import type { CapabilitiesResponse } from '../../bridge/agentd-routes.generated';
import i18next from '../../i18n';
import { settled, toast as pushToast, type ToastOptions } from '../../shell/toast';
import { failure, saveModels, saveRuntime } from './api';
import { modelsBody, modelVals, runtimeBody, runtimeVals, targetOf, type Handles, type Target, type Vals } from './fields';
import type { Native } from './native';
import { DELETE_WHAT, labelOf, rowOf } from './registry';
import type { WireModelSettings } from './wire';

export interface ToastSpec extends Pick<ToastOptions, 'about'> {
  message: string;
  severity?: Severity;
  action?: { label: string; onClick: () => void };
}

/** What the model shows and writes against: the saved settings (`SAVED_QUERY`) and the last agentd reads; `merge` folds a write's reply into the read. */
export interface Sources {
  native?: Native | null;
  runtime?: WireRuntimePublic | null;
  models?: WireModelSettings | null;
  merge?: (target: Target, reply: unknown) => void;
  reload?: (target: Target) => void;
  /** No row shows the saved mark: each change says so with 撤销. */
  everyUndo?: boolean;
}

/** The one danger-confirm wording for switching off schema rows marked destructive; `count` is undefined while counting, null when unknown. */
function deleteConfirm(ids: string[], answer: Pick<ConfirmSpec, 'onConfirm' | 'onCancel'>, count?: number | null): ConfirmSpec {
  const list = (words: string[]) => words.join(i18next.t('settings:listSep'));
  const what = list(ids.map((id) => DELETE_WHAT[id] ?? i18next.t('settings:deleteWhat.default')));
  const note = count === undefined ? i18next.t('settings:deleteConfirm.counting', { what }) : count === null ? i18next.t('settings:deleteConfirm.unknown', { what })
    : i18next.t('settings:deleteConfirm.counted', { what, count });
  return {
    title: i18next.t('settings:deleteConfirm.title', { label: list(ids.map(labelOf)) }),
    danger: true,
    alarm: i18next.t('settings:deleteConfirm.warning'),
    note,
    confirmLabel: i18next.t('settings:deleteConfirm.confirm'),
    ...answer,
  };
}

interface SaveResult { saved: boolean; notApplied: boolean }
interface Saved extends SaveResult { changed: Vals }
const NO_VALUES: Vals = {};

function notify({ message, ...opts }: ToastSpec): void {
  pushToast(message, opts);
}

export function useSettingsModel(src: Sources) {
  const bridge = getBridge();
  const qc = useQueryClient();
  const vals = useMemo<Vals>(
    () => ({ ...src.native?.saved, ...(src.runtime && runtimeVals(src.runtime)), ...(src.models && modelVals(src.models)) }),
    [src.native, src.runtime, src.models],
  );
  const rt = useRuntimeSnapshot();
  const [reloading, setReloading] = useState<Readonly<Record<string, boolean>>>({});
  const [ok, setOk] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const s = useRef(src);
  s.current = src;
  const now = useRef(vals);
  now.current = vals;

  const avatar = rt?.processes.avatar.state;
  const drawn = useRef(true);
  drawn.current = avatar === undefined || avatar === 'running';
  useEffect(() => {
    if (avatar === undefined) return;
    setReloading((was) => (avatar === 'running' ? Object.fromEntries(Object.entries(was).filter(([, left]) => !left)) : Object.fromEntries(Object.keys(was).map((id) => [id, true]))));
  }, [avatar]);

  const value = useCallback((id: string): SettingValue | undefined => vals[id], [vals]);

  /** Shows 已保存 on the row that holds `id`. */
  const flash = useCallback((id: string) => {
    const row = rowOf(id);
    setOk(row);
    window.setTimeout(() => setOk((o) => (o === row ? null : o)), 1200);
  }, []);

  /** config.json through the shell. `notApplied`: saved, but a live effect did not take, and its warning is on screen. */
  const saveNative = useCallback(
    async (changes: Vals, what: string): Promise<Saved> => {
      const failed = { saved: false, notApplied: false, changed: NO_VALUES }, about = Object.keys(changes);
      const before = now.current;
      const rows = s.current.native?.rows ?? {};
      let res;
      try {
        res = await writeSettings(qc, changes);
      } catch (e) {
        notify({ message: i18next.t('settings:model.notSaved', { what, reason: shellReason(e) }), severity: 'danger', about });
        return failed;
      }
      if (res.error) {
        notify({ message: i18next.t('settings:model.notSaved', { what, reason: saveRefused(res) }), severity: 'danger', about });
        return failed;
      }
      settled(about);
      const changed = Object.fromEntries(Object.entries(res.values).filter(([id, v]) => before[id] !== v));
      const redraws = Object.keys(changed).filter((id) => rows[id]?.restart === 'avatar');
      if (redraws.length) setReloading((r) => ({ ...r, ...Object.fromEntries(redraws.map((id) => [id, !drawn.current])) }));
      if (res.notApplied.length) notify({ message: i18next.t('settings:model.savedNeedsRestart', { list: res.notApplied.map(labelOf).join(i18next.t('settings:listSep')) }), severity: 'warning' });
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
      notify({ message: i18next.t('settings:model.notSaved', { what, reason }), severity: 'danger', about: Object.keys(changes) });
      return false;
    };
    const send = async () => {
      try {
        if (by.runtime) {
          if (!s.current.runtime) return refuse(i18next.t('settings:model.noRuntime'));
          const reply = await saveRuntime(runtimeBody(s.current.runtime, by.runtime, handles));
          s.current = { ...s.current, runtime: reply };
          s.current.merge?.('runtime', reply);
        }
        if (by.models) {
          if (!s.current.models) return refuse(i18next.t('settings:model.noModels'));
          const reply = await saveModels(modelsBody(s.current.models, by.models));
          s.current = { ...s.current, models: reply };
          s.current.merge?.('models', reply);
        }
      } catch (e) {
        const { text } = failure(e);
        if (isConflict(e)) (Object.keys(by) as Target[]).forEach((t) => s.current.reload?.(t));
        return refuse(text);
      }
      settled(Object.keys(changes));
      return true;
    };
    const saved = agentdSaves.current.then(send);
    agentdSaves.current = saved;
    return saved;
  }, []);

  const commit = useCallback(
    async (changes: Vals, what: string): Promise<Saved> => {
      const ids = Object.keys(changes);
      if (!ids.every((id) => targetOf(id))) return saveNative(changes, what);
      const saved = await saveAgentd(changes, what);
      const { runtime, models } = s.current;
      const held: Vals = { ...(runtime && runtimeVals(runtime)), ...(models && modelVals(models)) };
      return { saved, notApplied: false, changed: Object.fromEntries(ids.filter((id) => id in held).map((id) => [id, held[id]!])) };
    },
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
        // A switch not answered yet, null, has no value to go back to: saving null would turn it off and delete.
        const answered = Object.keys(all).some((k) => native?.rows[k]?.destructive && before[k] === null);
        if (!r.notApplied && (everyUndo || others.length > 0)) {
          const left = Object.entries({ ...all, ...r.changed });
          const undo = () => {
            const held: Vals = { ...now.current, ...writing.current };
            if (left.some(([k, x]) => k in held && JSON.stringify(held[k]) !== JSON.stringify(x))) return notify({ message: i18next.t('settings:model.changedAgain', { label: labelOf(id) }) });
            void set(id, old ?? null, Object.fromEntries(others.map((k) => [k, before[k] ?? null])));
          };
          notify({ message: i18next.t('settings:model.changed', { label: labelOf(id) }), ...(!answered && { action: { label: i18next.t('common:actions.undo'), onClick: undo } }) });
        }
        return true;
      };
      // Destructive switches going off, this one or those saved with it, ask first under their names; one not answered for yet, null, too.
      const gone = Object.keys(all).filter((k) => native?.rows[k]?.destructive && at[k] !== false && all[k] === false);
      if (gone.length > 0) {
        return new Promise<boolean>((resolve) => {
          const answer = { onConfirm: async () => resolve(await write()), onCancel: () => resolve(false) };
          // Several take some of the same records, so their counts do not add up.
          const asking = deleteConfirm(gone, answer, gone.length > 1 ? null : undefined);
          setConfirm(asking);
          // The count fills in when it arrives; a failed preview never blocks the switch.
          if (gone.length === 1) void bridge.settings.previewDestructive(gone[0]!).then(
            (p) => p.total,
            () => null,
          ).then((count) => setConfirm((c) => (c === asking ? deleteConfirm(gone, answer, count) : c)));
        });
      }
      // agentd lists the GPUs at the first such ask, and says so first where her voice would be slow.
      if (all.mute === false && at.mute === true) {
        return bridge.agentd.request<CapabilitiesResponse>('GET', '/capabilities?voice_speed=1').then(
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
    async (defaults: Vals): Promise<SaveResult> => {
      const changes = Object.fromEntries(Object.entries(defaults).filter(([id, v]) => vals[id] !== v));
      if (Object.keys(changes).length === 0) return { saved: true, notApplied: false };
      const { saved, notApplied } = await saveNative(changes, i18next.t('settings:model.defaults'));
      return { saved, notApplied };
    },
    [vals, saveNative],
  );

  return {
    vals,
    restarting: rt?.restarting ?? [],
    /** Saved rows that restart the renderer, true once she has left `running` since; her next `running` drops those. */
    reloading,
    restartWaits: rt?.restart_waits ?? [],
    ok,
    confirm,
    value,
    set,
    flash,
    setHandle,
    commit,
    save,
    resetTo,
    ask: setConfirm,
    notify,
  };
}

export type SettingsModel = ReturnType<typeof useSettingsModel>;
