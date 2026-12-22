// GET /plugins: the built-ins with agentd's reading of each, then the user's own plug-ins (agent/agentd/api/plugins.py), and the
// actions of the user's plug-ins as 快速输入's 「/」 list and ⌘K's 插件 group both offer them.
import { useEffect, useState } from 'react';
import { get } from '../bridge/agentd';
import i18next from '../i18n';
import { prerequisiteReason } from './switches';
import type { PluginId } from '../../../protocol/plugins/plugins.generated.mts';

/** A text of the plug-in's own: one string, or one per language code. */
type Localized = string | Readonly<Record<string, string>>;

/** The text in the display language, else zh-Hans, en, ja, else the first there is (agentd plugins/manifest.py text). */
export function localized(value: Localized | null | undefined, lang: string = i18next.language): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return value[lang] ?? value['zh-Hans'] ?? value.en ?? value.ja ?? Object.values(value)[0] ?? '';
}

export type ActionInput = 'screenshot' | 'selection' | 'typed';

interface UserPluginAction {
  id: string;
  title: Localized;
  inputs: readonly ActionInput[];
}

export type UserPluginSetting = { key: string; title: Localized; description: Localized | null } & (
  | { kind: 'switch'; default: boolean; value: boolean }
  | { kind: 'select'; options: ReadonlyArray<{ value: string; label: Localized }>; default: string; value: string }
  | { kind: 'slider'; min: number; max: number; step: number; default: number; value: number }
  | { kind: 'text'; default: string; value: string }
);

export interface BuiltinPlugin {
  kind: 'builtin';
  id: PluginId;
  icon: string;
  section: string;
  /** `<place>.<key>`: what it adds where while on. */
  entries: readonly string[];
  requires: readonly string[];
  running: boolean;
  state: 'off' | 'missing_prerequisite' | 'missing_account' | 'missing_service' | 'usable';
  requires_unmet: readonly string[];
  /** The kernel's readiness, for a plug-in that spends model quota. */
  account: { ready: boolean; error: string | null; source?: 'screen_live' | 'kernel' } | null;
  services: Record<string, { state: string; reason: string | null }>;
}

export interface UserPlugin {
  kind: 'user';
  id: string;
  /** A data: URL, or null. */
  icon: string | null;
  section: string;
  default: true;
  requires: readonly string[];
  permissions: readonly string[];
  outbound: readonly string[];
  cost: 'model';
  on: boolean;
  name: Localized;
  description: Localized | null;
  author: string | null;
  version: string | null;
  source: 'file';
  settings: readonly UserPluginSetting[];
  actions: readonly UserPluginAction[];
  state: 'off' | 'missing_prerequisite' | 'missing_account' | 'usable' | 'broken';
  /** Why a broken one did not load. */
  reason: string | null;
  requires_unmet: readonly string[];
}

export interface PluginTable {
  plugins: ReadonlyArray<BuiltinPlugin | UserPlugin>;
}

/** Every read of the table starts with this key; a change of a user plug-in invalidates it. */
export const PLUGIN_TABLE_KEY = ['plugins', 'table'] as const;

export const readPluginTable = () => get<PluginTable>('/plugins');

export const userPlugins = (table: PluginTable | undefined): UserPlugin[] =>
  (table?.plugins ?? []).filter((p): p is UserPlugin => p.kind === 'user');

/** One action of a user plug-in in 快速输入's 「/」 list and ⌘K's 插件 group. */
export interface PluginAction {
  key: string;
  plugin: string;
  action: string;
  label: string;
  pluginName: string;
  icon: string | null;
  inputs: readonly ActionInput[];
  /** The plug-in's name and what the action reads. */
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
  if (p.state === 'missing_prerequisite') return prerequisiteReason(p.requires_unmet);
  if (p.state === 'missing_account') return i18next.t('userPlugins:why.account');
  if (p.state === 'broken') return i18next.t('userPlugins:why.broken', { name });
  return i18next.t('userPlugins:why.off', { name });
}

/** Every action of every user plug-in that loaded, in the table's order; a broken one has none. */
export function pluginActions(table: PluginTable | undefined): PluginAction[] {
  return userPlugins(table).flatMap((p) => {
    const pluginName = localized(p.name);
    const off = offWhy(p);
    return p.actions.map((a) => {
      // What the action reads, in words.
      const reads = a.inputs.map((i) => i18next.t(`userPlugins:input.${i}`)).join(i18next.t('userPlugins:listSep'));
      return {
        key: `plugin-${p.id}-${a.id}`, plugin: p.id, action: a.id, label: localized(a.title), pluginName, icon: p.icon, inputs: a.inputs,
        hint: reads ? i18next.t('userPlugins:hint', { name: pluginName, reads }) : pluginName, on: p.on, off,
      };
    });
  });
}

/** The table, read once from GET /plugins while `want` holds, for the desktop, which has no query cache; `failed` is the
 *  read's error until `retry`, or `want` turning true again, reads it again. */
export function usePluginTableRead(want: boolean): { table: PluginTable | undefined; failed: unknown; retry: () => void } {
  const [table, setTable] = useState<PluginTable>();
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  useEffect(() => {
    if (!want || asked) return;
    setAsked(true);
    readPluginTable().then(setTable, (e: unknown) => {
      console.error('plugin table read failed', e);
      setFailed(e);
    });
  }, [want, asked]);
  // A failed read is tried again the next time `want` turns true.
  useEffect(() => {
    if (want || failed == null) return;
    setFailed(null);
    setAsked(false);
  }, [want, failed]);
  return {
    table,
    failed,
    retry: () => {
      setFailed(null);
      setAsked(false);
    },
  };
}

export const usePluginTableOnce = (want: boolean): PluginTable | undefined => usePluginTableRead(want).table;

/** The hint of the action a line ran, by its `<id>.<action>` (agentd's `turn_accepted` `plugin`). */
export const actionHint = (table: PluginTable | undefined, ran: string): string | null =>
  pluginActions(table).find((a) => `${a.plugin}.${a.action}` === ran)?.hint ?? null;
