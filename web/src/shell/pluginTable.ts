// GET /plugins: agentd's reading of each built-in, and the user's own plug-ins (agent/agentd/api/plugins.py), and the
// actions of the user's plug-ins as 快速输入's 「/」 list and ⌘K's 插件 group both offer them.
import { useEffect, useState } from 'react';
import { get } from '../bridge/agentd';
import type { PluginsTableResponse } from '../bridge/agentd-routes.generated';
import i18next from '../i18n';
import { prerequisiteReason } from './switches';

/** A text of the plug-in's own: one string, or one per language code. */
type Localized = string | Readonly<Record<string, string>>;

/** The text in the display language, else zh-Hans, en, ja, else the first there is (agentd plugins/manifest.py text). */
export function localized(value: Localized | null | undefined): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return value[i18next.language] ?? value['zh-Hans'] ?? value.en ?? value.ja ?? Object.values(value)[0] ?? '';
}

export type PluginTable = PluginsTableResponse;
/** One of the user's own plug-ins; `prompt` is what one made in the app asks, `reason` why a broken one did not load. */
export type UserPlugin = PluginTable['user'][number];
export type UserPluginSetting = UserPlugin['settings'][number];
export type ActionInput = UserPlugin['actions'][number]['inputs'][number];

/** Every read of the table starts with this key; a change of a user plug-in invalidates it. */
export const PLUGIN_TABLE_KEY = ['plugins', 'table'] as const;

export const readPluginTable = () => get<PluginTable>('/plugins');

/** One action of a user plug-in in 快速输入's 「/」 list and ⌘K's 插件 group. */
export interface PluginAction {
  key: string;
  plugin: string;
  action: string;
  label: string;
  pluginName: string;
  icon: string | null;
  inputs: readonly ActionInput[];
  /** The plug-in's name, unless the action's is the same, and what the action reads. */
  hint: string;
  /** The plug-in is switched on (it may still lack what it needs: `off` says). */
  on: boolean;
  /** Why it cannot run now; null while it can. */
  off: string | null;
}

/** Why a user plug-in's actions cannot run, by its state; null while usable. */
export function offWhy(p: UserPlugin): string | null {
  const name = localized(p.name);
  if (p.state === 'usable') return null;
  if (p.state === 'missing_prerequisite') return prerequisiteReason(p.unmet);
  if (p.state === 'missing_account') return i18next.t('userPlugins:why.account');
  if (p.state === 'broken') return i18next.t('userPlugins:why.broken', { name });
  return i18next.t('userPlugins:why.off', { name });
}

/** Every action of every user plug-in that loaded, in the table's order; a broken one has none. */
export function pluginActions(table: PluginTable | undefined): PluginAction[] {
  return (table?.user ?? []).flatMap((p) => {
    const pluginName = localized(p.name);
    const off = offWhy(p);
    return p.actions.map((a) => {
      const reads = a.inputs.map((i) => i18next.t(`userPlugins:input.${i}`)).join(i18next.t('userPlugins:listSep'));
      return {
        key: `plugin-${p.id}/${a.id}`, plugin: p.id, action: a.id, label: localized(a.title), pluginName, icon: p.icon, inputs: a.inputs,
        hint: p.prompt != null ? reads : reads ? i18next.t('userPlugins:hint', { name: pluginName, reads }) : pluginName, on: p.on, off,
      };
    });
  });
}

/** The table, read from GET /plugins each time `want` turns true, for the desktop, which has no query cache and no word of a
 *  plug-in switched off meanwhile; `failed` is the read's error until `retry`, or `want` turning true again, reads it again. */
export function usePluginTableRead(want: boolean): { table: PluginTable | undefined; failed: unknown; retry: () => void } {
  const [table, setTable] = useState<PluginTable>();
  const [failed, setFailed] = useState<unknown>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!want) return;
    let live = true;
    readPluginTable().then((t) => live && setTable(t), (e: unknown) => {
      console.error('plugin table read failed', e);
      if (live) setFailed(e);
    });
    return () => {
      live = false;
      setTable(undefined);
      setFailed(null);
    };
  }, [want, tries]);
  return { table, failed, retry: () => setTries((n) => n + 1) };
}

/** The plug-in a line ran and what it read, by its `<id>.<action>` (agentd's `turn_accepted` `plugin`). */
export function actionHint(table: PluginTable | undefined, ran: string): string | null {
  const a = pluginActions(table).find((x) => `${x.plugin}.${x.action}` === ran);
  if (!a || a.label !== a.pluginName) return a?.hint ?? null;
  return a.hint ? i18next.t('userPlugins:hint', { name: a.label, reads: a.hint }) : a.label;
}
