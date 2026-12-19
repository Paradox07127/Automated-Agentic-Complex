import { useSyncExternalStore } from 'react';
import i18next from '../../i18n';
import { pluginKey, type PluginId } from '../../shell/plugins';
import { pluginSaveChanges } from '../../shell/switches';
import { failure, readBriefSettings, saveBriefSettings } from './api';
import { useSettings, type RuntimeView } from './ctx';
import type { Vals } from './fields';
import type { SettingsModel } from './model';
import { labelOf } from './registry';

// ⌘K's 每日简报 turned on also turns on the daily report agentd holds, once its rows have read agentd's brief settings.
let dailyDue = false;
const heard = new Set<() => void>();

export function markDailyDue(on: boolean) {
  if (dailyDue === on) return;
  dailyDue = on;
  heard.forEach((fn) => fn());
}

export const useDailyDue = () =>
  useSyncExternalStore(
    (fn) => {
      heard.add(fn);
      return () => void heard.delete(fn);
    },
    () => dailyDue,
  );

/** 每日简报 saved on (`saved` resolves true) also turns on the daily report agentd holds, when agentd holds it off. */
export function dailyOnAfter(saved: void | Promise<boolean>, model: Pick<SettingsModel, 'notify'>) {
  void Promise.resolve(saved).then(async (ok) => {
    if (ok !== true) return;
    const b = await readBriefSettings().catch(() => null);
    if (b?.daily !== false) return;
    // The switch's own notice stays.
    await saveBriefSettings({ daily: true }).catch((e: unknown) => {
      const label = labelOf(pluginKey('daily_brief'));
      model.notify({ message: i18next.t('settingsGroups:see.notSaved', { label, error: failure(e).text }), severity: 'danger', persistent: true });
    });
  });
}

/** Whether the kernel 「AI 对话」 runs on is read: saved, or the runtime's. */
export const kernelKnown = (model: Pick<SettingsModel, 'value'>, runtime: RuntimeView | null) => model.value('kernel') != null || runtime?.selected != null;

/** What saving plug-in `id` on or off writes beyond its switch, as its card's switch does. */
export function alsoSaved(id: PluginId, on: boolean): Vals | undefined {
  return id === 'coding_sessions' ? { agent_sessions: on } : undefined;
}

/**
 * Turns a plug-in on or off as its card's switch does, `with` (prerequisites to turn on) saved with it. 「AI 对话」 takes
 * harness_bridge with it for another kernel than Pi, saved at once with undo.
 */
export function usePluginFlip() {
  const { model, runtime } = useSettings();
  const known = kernelKnown(model, runtime);
  const pi = String(model.value('kernel') ?? runtime?.selected ?? 'pi') === 'pi';
  return (id: PluginId, next: boolean, withIds: readonly PluginId[] = []) => {
    if (!known && [id, ...withIds].includes('light_ai')) return;
    if (id === 'light_ai') {
      const want: Vals = pluginSaveChanges('light_ai', next, pi);
      const changes = Object.fromEntries(Object.entries(want).filter(([k, v]) => model.vals[k] !== v));
      if (Object.keys(changes).length === 0) return;
      const old = Object.fromEntries(Object.keys(changes).map((k) => [k, model.vals[k] ?? null]));
      const what = labelOf(pluginKey('light_ai'));
      void model.save(changes, what).then((ok) => ok && model.notify({ message: i18next.t('settingsGroups:shared.changed', { label: what }), action: { label: i18next.t('common:actions.undo'), onClick: () => void model.save(old, what) } }));
      return;
    }
    const extra: Vals = Object.assign({}, alsoSaved(id, next), ...withIds.map((p) => pluginSaveChanges(p, true, pi)));
    const saved = model.set(pluginKey(id), next, Object.keys(extra).length ? extra : undefined);
    if (id === 'daily_brief' && next) dailyOnAfter(saved, model);
  };
}
