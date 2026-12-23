import { appNow } from '../../bridge/clock';
import { createElement, Fragment, useEffect, useState } from 'react';
import { AgentdCallError } from '../../bridge/agentd';
import { CARD_TABLE } from '../../bridge/components';
import i18next from '../../i18n';
import { pluginKey } from '../../shell/plugins';
import { Btn } from '../../ui';
import { pluginSaveChanges } from '../../shell/switches';
import { failure, readBriefSettings, saveBriefSettings } from './api';
import { useSettings, type RuntimeView } from './ctx';
import type { Vals } from './fields';
import { firstUse, saveChoice } from './firstUse';
import type { SettingsModel, ToastSpec } from './model';
import { labelOf } from './registry';
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

const BRIEF_RETRY_MS = 2000;
const BRIEF_WAIT_MS = 60_000;

/** agentd holds the daily report only while 每日简报 runs: the one running at the save answers it has none, or none answers,
 *  until the backend restarted with the switch on. */
async function readBriefsAfterRestart() {
  const until = Date.now() + BRIEF_WAIT_MS;
  for (;;) {
    try {
      return await readBriefSettings();
    } catch (e: unknown) {
      const restarting = e instanceof AgentdCallError && (e.code === 'observation_briefs_unavailable' || e.code === 'offline');
      if (!restarting || Date.now() >= until) throw e;
      await new Promise((r) => setTimeout(r, BRIEF_RETRY_MS));
    }
  }
}

/** 每日简报 saved on (`saved` resolves true) also turns on the daily report agentd holds, when agentd holds it off. */
export function dailyOnAfter(saved: void | Promise<boolean>, model: { notify: (t: ToastSpec) => void }) {
  void Promise.resolve(saved).then(async (ok) => {
    if (ok !== true) return;
    try {
      const b = await readBriefsAfterRestart();
      if (b.daily !== false) return;
      // The switch's own notice stays.
      await saveBriefSettings({ daily: true });
    } catch (e: unknown) {
      const label = labelOf(pluginKey('daily_brief'));
      model.notify({ message: i18next.t('settingsGroups:see.notSaved', { label, error: failure(e).text }), severity: 'danger', persistent: true });
    }
  });
}

/** A backend restart takes about a minute on Windows. */
const SWITCH_RESTART_MS = 90_000;

export interface Switching {
  id: PluginId;
  on: boolean;
}

/** The plug-ins switched less than SWITCH_RESTART_MS ago whose backend restart has not come back yet, and which way each went. */
export function useSwitching(model: Pick<SettingsModel, 'pending' | 'vals'>): Switching[] {
  const [, tick] = useState(0);
  const recent = PLUGINS.filter((p) => {
    const at = model.pending[pluginKey(p.id)]?.at;
    return at != null && appNow() - at < SWITCH_RESTART_MS;
  });
  const first = Math.min(...recent.map((p) => model.pending[pluginKey(p.id)]!.at));
  useEffect(() => {
    if (!Number.isFinite(first)) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), first + SWITCH_RESTART_MS - appNow());
    return () => window.clearTimeout(timer);
  }, [first]);
  return recent.map((p) => ({ id: p.id, on: model.vals[pluginKey(p.id)] === true }));
}

export const switchingText = (switching: readonly Switching[]) =>
  i18next.t('settings:applyBar.switching', {
    what: switching.map((s) => i18next.t(s.on ? 'settings:applyBar.switchOn' : 'settings:applyBar.switchOff', { name: labelOf(pluginKey(s.id)) })).join(i18next.t('settings:listSep')),
  });

/** Whether the kernel 「AI 对话」 runs on is read: saved, or the runtime's. With 「AI 对话」 off agentd answers no runtime, so it turns on
 *  with selectedKernel's Pi. */
export const kernelKnown = (model: Pick<SettingsModel, 'value'>, runtime: RuntimeView | null) =>
  model.value('kernel') != null || runtime?.selected != null || (model.value(pluginKey('light_ai')) === false && model.value(pluginKey('harness_bridge')) === false);

/** The kernel 「AI 对话」 runs on: saved, else the runtime's, else Pi. */
export const selectedKernel = (model: Pick<SettingsModel, 'value'>, runtime: RuntimeView | null) => String(model.value('kernel') ?? runtime?.selected ?? 'pi');

/**
 * Turns a plug-in on or off as its card's switch does, `with` (prerequisites to turn on) saved with it. 「AI 对话」 takes
 * harness_bridge with it for another kernel than Pi, saved at once with undo. Resolves false when nothing was saved: the kernel
 * is not read yet, the save failed or was cancelled at its ask, or the card table is downloaded first.
 */
export function usePluginFlip() {
  const { model, runtime, goRow } = useSettings();
  const known = kernelKnown(model, runtime);
  const pi = selectedKernel(model, runtime) === 'pi';
  return (id: PluginId, next: boolean, withIds: readonly PluginId[] = []): Promise<boolean> => {
    if (!known && [id, ...withIds].includes('light_ai')) return Promise.resolve(false);
    const prereqs: Vals = Object.assign({}, ...withIds.map((p) => pluginSaveChanges(p, true, pi)));
    if (id === 'light_ai') {
      const want: Vals = { ...pluginSaveChanges('light_ai', next, pi), ...prereqs };
      const changes = Object.fromEntries(Object.entries(want).filter(([k, v]) => model.vals[k] !== v));
      if (Object.keys(changes).length === 0) return Promise.resolve(true);
      const old = Object.fromEntries(Object.keys(changes).map((k) => [k, model.vals[k] ?? null]));
      const what = labelOf(pluginKey('light_ai'));
      return model.save(changes, what).then((ok) => {
        if (ok) model.notify({ message: i18next.t('settingsGroups:shared.changed', { label: what }), action: { label: i18next.t('common:actions.undo'), onClick: () => void model.save(old, what) } });
        return ok;
      });
    }
    const extra: Vals = Object.assign({}, id === 'coding_sessions' ? { agent_sessions: next } : undefined, prereqs);
    const write = () => {
      const saved = model.set(pluginKey(id), next, Object.keys(extra).length ? extra : undefined);
      if (id === 'daily_brief' && next) dailyOnAfter(saved, model);
      return Promise.resolve(saved).then((ok) => ok !== false);
    };
    if (next && [id, ...withIds].includes('card_game')) return firstUse(CARD_TABLE, model.ask, write, () => saveChoice({ ...extra, [pluginKey(id)]: true }, labelOf(pluginKey(id))));
    if (id !== 'screen_awareness' || next) return write();
    // Turning it off keeps what it observed: asked once, with the way to clear those records first.
    return new Promise((resolve) => {
      const clear = () => {
        resolve(false);
        model.ask(null);
        goRow('delrecent');
      };
      model.ask({
        title: i18next.t('settings:awarenessOff.title', { name: labelOf(pluginKey(id)) }),
        note: createElement(Fragment, null, i18next.t('settings:awarenessOff.note'), ' ', createElement(Btn, { variant: 'link', size: 'sm', onClick: clear, children: i18next.t('settings:awarenessOff.clear') })),
        confirmLabel: i18next.t('settings:awarenessOff.confirm'),
        onConfirm: async () => resolve(await write()),
        onCancel: () => resolve(false),
      });
    });
  };
}
