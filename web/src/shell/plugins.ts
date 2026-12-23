import { create } from 'zustand';
import type { SettingValue } from '../bridge';
import { PLUGINS, type PluginId } from '../../../protocol/plugins/plugins.generated.mts';

/** Every plug-in with its switch; pages read it as is. */
export type PluginState = Readonly<Record<PluginId, boolean>>;

/** The settings id of a plug-in's switch: config.json `plugins.<id>`. */
export const pluginKey = (id: PluginId) => `plugins.${id}`;

export const DEFAULT_PLUGINS: PluginState = Object.fromEntries(PLUGINS.map((p) => [p.id, p.default])) as PluginState;

/** Saved settings to the full switch table: a missing or non-boolean value takes the manifest default. */
export function pluginState(saved: Readonly<Record<string, SettingValue | undefined>>): PluginState {
  return Object.fromEntries(PLUGINS.map((p) => {
    const v = saved[pluginKey(p.id)];
    return [p.id, typeof v === 'boolean' ? v : p.default];
  })) as PluginState;
}

const useRunning = create<PluginState>(() => DEFAULT_PLUGINS);
export const getPlugins = useRunning.getState;
export const usePlugins = (): PluginState => useRunning();

/** Listeners hear only a real change. */
function apply(next: PluginState): void {
  if (PLUGINS.some((p) => next[p.id] !== getPlugins()[p.id])) useRunning.setState(next, true);
}

/** Takes the switches from saved settings. */
export function setPlugins(saved: Readonly<Record<string, SettingValue | undefined>>): void {
  apply(pluginState(saved));
}

/** Takes running plug-ins reported by agentd `/capabilities` or native `desktop.onState`. */
export function setRunningPlugins(raw: PluginState | readonly PluginId[]): void {
  apply(Array.isArray(raw) ? (Object.fromEntries(PLUGINS.map((p) => [p.id, raw.includes(p.id)])) as PluginState) : (raw as PluginState));
}

/** Why the last `/capabilities` read failed while agentd ran, with a retry; null once it answers or while agentd is not up. */
export type CapabilitiesFailure = { reason: string; retry: () => void } | null;

const useFailure = create<{ failure: CapabilitiesFailure }>(() => ({ failure: null }));
export const setCapabilitiesFailure = (failure: CapabilitiesFailure): void => useFailure.setState({ failure });
export const useCapabilitiesFailure = (): CapabilitiesFailure => useFailure((s) => s.failure);

/** agentd's `409 {"error":"plugin_off"}` (an AgentdCallError) for a route whose plug-in it does not run, or an Error wrapping it as its cause. */
export function isPluginOff(e: unknown): boolean {
  return e instanceof Error && ((e as { code?: unknown }).code === 'plugin_off' || isPluginOff(e.cause));
}
