import { createElement, Fragment } from 'react';
import { CARD_TABLE } from '../../../../protocol/ui-bridge/components.mts';
import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { pluginKey } from '../../shell/plugins';
import { Btn } from '../../ui';
import { pluginSaveChanges } from '../../shell/switches';
import { useSettings, type RuntimeView, type SettingsCtxValue } from './ctx';
import type { Vals } from './fields';
import { firstUse } from './firstUse';
import { nameOf } from './groups/Components';
import type { SettingsModel } from './model';
import { ASKED, askReadings, readingsOf } from './readings';
import { labelOf } from './registry';
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

/** The plug-ins whose switch was saved and whose backend restart has not come back yet, and which way each went. */
export const switchingOf = (model: Pick<SettingsModel, 'restarting' | 'vals'>): { id: PluginId; on: boolean }[] =>
  PLUGINS.filter((p) => model.restarting.includes(pluginKey(p.id))).map((p) => ({ id: p.id, on: model.vals[pluginKey(p.id)] === true }));

/** What the backend restart under way is for: each saved switch, and each other row by its name; and what it still waits for. */
export const switchingText = (model: Pick<SettingsModel, 'restarting' | 'restartWaits' | 'vals'>) =>
  i18next.t(model.restartWaits.length > 0 ? 'settings:applyBar.waiting' : 'settings:applyBar.switching', {
    waits: model.restartWaits.map((w) => i18next.t(`settings:applyBar.waits.${w}`)).join(i18next.t('settings:listSep')),
    what: model.restarting
      .map((id) => {
        const value = model.vals[id];
        return i18next.t(value === true ? 'settings:applyBar.switchOn' : value === false ? 'settings:applyBar.switchOff' : 'settings:applyBar.switchRow', { name: nameOf(id) ?? labelOf(id) });
      })
      .join(i18next.t('settings:listSep')),
  });

/** The kernel 「AI 对话」 runs on: saved, else the runtime's, else Pi. */
export const selectedKernel = (model: Pick<SettingsModel, 'value'>, runtime: RuntimeView | null) => String(model.value('kernel') ?? runtime?.selected ?? 'pi');

/**
 * Turns a plug-in on or off as its card's switch does, `with` (prerequisites to turn on) saved with it; 「AI 对话」
 * at once with undo. What it reads by switches of their own is asked first and saved with it. Resolves false when nothing was saved:
 * the save failed or was cancelled at its ask, or the card table is downloaded first.
 */
export const usePluginFlip = () => pluginFlip(useSettings());

export function pluginFlip({ model, goRow }: Pick<SettingsCtxValue, 'model' | 'goRow'>) {
  return (id: PluginId, next: boolean, withIds: readonly PluginId[] = []): Promise<boolean> => {
    const prereqs: Vals = Object.assign({}, ...withIds.map((p) => pluginSaveChanges(p, true)));
    const asks = next ? readingsOf([id, ...withIds], model.vals) : {}, asking = Object.keys(asks).length > 0;
    if (id === 'light_ai' && !asking) {
      const want: Vals = { ...pluginSaveChanges('light_ai', next), ...prereqs };
      const changes = Object.fromEntries(Object.entries(want).filter(([k, v]) => model.vals[k] !== v));
      if (Object.keys(changes).length === 0) return Promise.resolve(true);
      const old = Object.fromEntries(Object.keys(changes).map((k) => [k, model.vals[k] ?? null]));
      const what = labelOf(pluginKey('light_ai'));
      return model.save(changes, what).then((ok) => {
        if (ok) model.notify({ message: i18next.t('settings:model.changed', { label: what }), action: { label: i18next.t('common:actions.undo'), onClick: () => void model.save(old, what) } });
        return ok;
      });
    }
    const extra: Vals = Object.assign({}, id === 'coding_sessions' ? { agent_sessions: next } : undefined, prereqs);
    const write = (picked?: Vals) => {
      const saved = model.set(pluginKey(id), next, { ...extra, ...picked });
      return Promise.resolve(saved).then((ok) => ok !== false);
    };
    if (next && [id, ...withIds].includes('card_game')) return firstUse(CARD_TABLE, model.ask, () => write(), { ...extra, [pluginKey(id)]: true });
    if (asking) return askReadings(model, i18next.t('shell:palette.plugin.on', { name: [id, ...withIds].map((p) => labelOf(pluginKey(p))).join(i18next.t('settings:listSep')) }), asks, i18next.t('settings:featureBoard.turnOn'),
      // One not answered for yet and left off stays so, and is not asked about again: a no would delete what it kept.
      async (picked) => {
        const left = (k: string, on: boolean) => !on && !asks[k as keyof typeof asks] && model.vals[k] === null;
        if (Object.entries(picked).some(([k, on]) => left(k, on))) await getBridge().guide.mark(ASKED);
        return write(Object.fromEntries(Object.entries(picked).filter(([k, on]) => !left(k, on))));
      });
    if (next || id !== 'screen_awareness') return write();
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
