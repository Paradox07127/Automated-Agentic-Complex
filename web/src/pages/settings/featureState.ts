import { createContext, useContext } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import type { RuntimeService } from '../../bridge/runtimeSnapshot';
import { codeText } from '../../domain/errorText';
import i18next from '../../i18n';
import { PLUGIN_TABLE_KEY, readPluginTable, type BuiltinPlugin } from '../../shell/pluginTable';
import { pluginKey, usePlugins, type PluginState } from '../../shell/plugins';
import { prerequisiteReason, unmetRequires } from '../../shell/switches';
import { useSettings } from './ctx';
import type { PermRow } from './perms';
import { SERVICE_NAME } from './servicesDraft';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';

/** agentd's reading of one built-in plug-in in `GET /plugins` (agent/agentd/models/plugin_state.py). */
export type AgentdPlugin = Pick<BuiltinPlugin, 'running' | 'state' | 'account' | 'services'>;

export type FeatureStateId = 'off' | 'restart' | 'missing_permission' | 'missing_prerequisite' | 'missing_account' | 'missing_service' | 'unknown' | 'usable';

export interface Feature {
  state: FeatureStateId;
  /** The kinds not granted, the `a|b` items not met, or the services down, by state. */
  missing: string[];
  /** One sentence on why it cannot be used, when the state word alone does not say it. */
  why: string | null;
}

export interface FeatureInput {
  saved: boolean;
  /** The running plug-ins. */
  plugins: PluginState;
  /** This plug-in in `GET /plugins`; 'offline' when agentd did not answer, 'reading' before it has. */
  agentd: AgentdPlugin | 'offline' | 'reading';
  perms: readonly Pick<PermRow, 'kind' | 'state'>[];
  /** app.runtime's `services`: the shell's own reading of each service it runs or checks. */
  runtimeServices: Readonly<Partial<Record<ServiceId, RuntimeService | null>>>;
}

const UP: ReadonlySet<string> = new Set(['running', 'starting', 'external']);

/** Whether the shell sees the service down: off, a `url` its port refused, or a run one not running. */
function down(rt: RuntimeService | null | undefined): boolean {
  if (!rt) return false;
  if (rt.mode === 'off') return true;
  if (rt.mode === 'url') return rt.reachable === false;
  return rt.state != null && !UP.has(rt.state.kind);
}

const manifest = (id: PluginId) => PLUGINS.find((p) => p.id === id)!;

const state = (s: FeatureStateId, missing: string[] = [], why: string | null = null): Feature => ({ state: s, missing, why });

/** Whether a plug-in can be used now, and what it lacks: its switch, the restart, permissions, then agentd's account of it. */
export function featureState(plugin: PluginId, { saved, plugins, agentd, perms, runtimeServices }: FeatureInput): Feature {
  if (!saved) return state('off');
  if (!plugins[plugin]) return state('restart');
  // The shell reports a kind its platform has not got as `unsupported`; one it leaves out it has not got either.
  const need = (manifest(plugin).permissions as readonly string[]).filter((k) => {
    const s = perms.find((p) => p.kind === k)?.state;
    return s === 'denied' || s === 'notDetermined';
  });
  if (need.length) return state('missing_permission', need);
  if (agentd === 'offline') return state('unknown', [], i18next.t('settings:feature.why.offline'));
  if (agentd === 'reading') return state('unknown', [], i18next.t('settings:feature.why.reading'));
  const unmet = unmetRequires(plugin, plugins);
  if (unmet.length) return state('missing_prerequisite', unmet, prerequisiteReason(unmet));
  if (agentd.state === 'missing_account' && (plugin === 'screen_live' || agentd.account?.source === 'screen_live')) {
    return state('missing_account', agentd.account?.source === 'screen_live' ? ['screen_live'] : [], agentd.account?.error === 'secret_store_unavailable'
      ? i18next.t('settingsGroups:liveScreen.storageError') : i18next.t('settingsGroups:liveScreen.key'));
  }
  if (agentd.state === 'missing_account') return state('missing_account', [], codeText(agentd.account?.error) ?? i18next.t('settings:feature.why.account'));
  const gone = Object.entries(agentd.services)
    .filter(([id, s]) => s.state === 'off' || s.state === 'unavailable' || s.state === 'degraded' || (s.state === 'unknown' && down(runtimeServices[id as ServiceId])))
    .map(([id]) => id);
  if (agentd.state === 'missing_service' || gone.length) {
    const names = gone.map((id) => SERVICE_NAME[id as ServiceId] ?? id).join(i18next.t('settings:listSep'));
    return state('missing_service', gone, names ? i18next.t('settings:feature.why.service', { names }) : null);
  }
  // agentd's reading behind the shell's: it has not yet seen the switches the shell runs.
  if (agentd.state === 'missing_prerequisite' || agentd.state === 'off') return state('unknown', [], i18next.t('settings:feature.why.reading'));
  return state('usable');
}

/** 功能's read of the services' runtime for its service cards; null outside that page, where a band shows no card state. */
export const FeatureServices = createContext<FeatureInput['runtimeServices'] | null>(null);

/** On the 功能 page: each band is a card in its section's grid, its rows folded under 细项. */
export const FeatureCards = createContext(false);

/** `GET /plugins`, read again when a switch is saved, the backend restarts into new switches or comes back, the AI engine's
 *  readiness changes, and the window regains focus. */
export function usePluginsState() {
  const { model, agentdOff, runtime } = useSettings();
  const running = usePlugins();
  // Saved and running switches in the key: each change is a new read, shared by every card.
  const switches = PLUGINS.map((p) => `${String(model.vals[pluginKey(p.id)])}${running[p.id]}`).join();
  // A plug-in's account is the engine's readiness, which agentd reports in `/character/runtime` and not in a plug-in event.
  const engine = `${agentdOff}${String(runtime?.wire.ready)}${String(runtime?.wire.error)}`;
  return useQuery({
    queryKey: [...PLUGIN_TABLE_KEY, switches, engine],
    queryFn: readPluginTable,
    placeholderData: keepPreviousData,
  });
}

/** A plug-in's state on its card. */
export function useFeature(plugin: PluginId): Feature {
  const { model, perms, agentdOff } = useSettings();
  const plugins = usePlugins();
  const runtimeServices = useContext(FeatureServices) ?? {};
  const q = usePluginsState();
  const item = q.data?.plugins.find((p): p is BuiltinPlugin => p.kind === 'builtin' && p.id === plugin);
  const agentd = agentdOff || q.isError ? 'offline' : item ?? 'reading';
  return featureState(plugin, { saved: model.vals[pluginKey(plugin)] === true, plugins, agentd, perms, runtimeServices });
}
