// The plug-ins config.json's `plugins` turns on and off (protocol/plugins/plugins.json), and the subsystems this shell
// starts for them.
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { isObject } from './json.ts';

export type { PluginId };

/** Each plug-in, on or off. */
export type Plugins = Readonly<Record<PluginId, boolean>>;

/** In the registry's order. */
export const PLUGIN_IDS: readonly PluginId[] = PLUGINS.map((p) => p.id);

/** The registry's `default` of each. */
export const DEFAULT_PLUGINS: Plugins = Object.fromEntries(PLUGINS.map((p) => [p.id, p.default])) as Record<PluginId, boolean>;

export const isPluginId = (id: string): id is PluginId => Object.hasOwn(DEFAULT_PLUGINS, id);

/** config.json from when another engine than Pi had a switch of its own (`harness_bridge`) with it folded into 「AI 对话」's; null without it. */
export function oneChatSwitch(config: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const { plugins } = config;
  if (!isObject(plugins) || !('harness_bridge' in plugins)) return null;
  const { harness_bridge, ...rest } = plugins;
  return { ...config, plugins: harness_bridge === true ? { ...rest, light_ai: true } : rest };
}

/**
 * What this shell starts, the registry's `shell.subsystems` of the plug-ins that run:
 * `pushToTalk` 按住说话's key; `attention` each attention sample sent to agentd (the sampler itself runs for give-way);
 * `activity` and `timeline` the recorders; `context` the screen context capturer; `reading` the 屏幕识读 entry; `hooks` the session
 * hook script in `<support>/bin`.
 */
export type Subsystem = typeof PLUGINS[number]['shell']['subsystems'][number];

/** What config.json's `plugins` (`saved`) says of it. */
export const savedOn = (id: PluginId, saved: Record<string, unknown> | null): boolean => (saved?.[id] ?? DEFAULT_PLUGINS[id]) === true;

/** What agentd runs with once it has read config.json's `plugins` (`saved`) again: the switches that need no restart as saved. */
export const followed = (running: Plugins, saved: Record<string, unknown> | null): Plugins =>
  Object.fromEntries(PLUGINS.map((p) => [p.id, p.restart === 'none' ? savedOn(p.id, saved) : running[p.id]])) as Record<PluginId, boolean>;

/** The plug-ins in use while a restart waits: of those agentd runs with, not one switched off in config.json's `plugins` (`saved`). */
export const pluginsInUse = (running: Plugins, saved: Record<string, unknown> | null): Plugins =>
  Object.fromEntries(PLUGIN_IDS.map((id) => [id, running[id] && savedOn(id, saved)])) as Record<PluginId, boolean>;

/** Whether agentd goes on reading and keeping the user's screen until its restart: that must not wait. */
export const readsOn = (running: Plugins, now: Plugins): boolean => running.screen_awareness && !now.screen_awareness;

/** Whether a plug-in that is on runs: one part of each of its `requires` runs too (agentd infra/plugins.py `resolve`). */
const runs = (id: PluginId, plugins: Plugins): boolean =>
  plugins[id] && PLUGINS.find((p) => p.id === id)!.requires.every((item) => item.split('|').some((part) => runs(part as PluginId, plugins)));

/** The same on every platform: what the helper cannot do, its hello's ops say. */
export function shellPlan(plugins: Plugins): ReadonlySet<Subsystem> {
  return new Set(PLUGINS.filter((p) => runs(p.id, plugins)).flatMap((p): readonly Subsystem[] => p.shell.subsystems));
}
