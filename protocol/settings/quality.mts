import { SETTINGS } from './settings.generated.mts';

// Each preset is an atomic edit. Only these rows reset when picking one.
export const QUALITY_TIERS = {
  ultra: { render_aa: 'ssaa', render_shadow: '2048', render_ground_shadow: 'cast', render_sharpen: 0,
    render_scale: 1, render_model_detail: '100', render_texture_limit: '0', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  high: { render_aa: 'taa', render_shadow: '1024', render_ground_shadow: 'cast', render_sharpen: 0,
    render_scale: 1, render_model_detail: '100', render_texture_limit: 'auto', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  medium: { render_aa: 'taa', render_shadow: '512', render_ground_shadow: 'contact', render_sharpen: 0.35,
    render_scale: 0.85, render_model_detail: '100', render_texture_limit: '1024', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  low: { render_aa: 'taa', render_shadow: '512', render_ground_shadow: 'off', render_sharpen: 0.35,
    render_scale: 0.85, render_model_detail: '75', render_texture_limit: '1024', render_self_shadow: true, render_extra_lights: true, render_bloom: false, render_particles: false },
  light: { render_aa: 'off', render_shadow: '512', render_ground_shadow: 'off', render_sharpen: 0.2,
    render_scale: 0.5, render_model_detail: '50', render_texture_limit: '512', render_self_shadow: true, render_extra_lights: true, render_bloom: false, render_particles: false },
} satisfies Record<string, Record<string, boolean | string | number>>;
type QualityKey = keyof typeof QUALITY_TIERS.high;
/** The presets' config keys by row id. */
export const QUALITY_ROWS = Object.fromEntries(SETTINGS.filter((s) => s.key in QUALITY_TIERS.high).map((s) => [s.id, s.key as QualityKey]));

export type QualityTier = keyof typeof QUALITY_TIERS;
export const QUALITY_KEYS = Object.values(QUALITY_ROWS);
type Values = Record<string, unknown>;

export const tierOf = (values: Values): string =>
  Object.entries(QUALITY_TIERS).find(([, rows]) => QUALITY_KEYS.every((k) => rows[k] === values[k]))?.[0] ?? 'custom';

/** `old` with `changes`, by config key: a tier alone writes its rows, a row alone makes it 自定义, and a tier sent with rows stays only while all its rows match. */
export function withQuality<V extends Values>(old: V, changes: Partial<V>): V {
  const next = { ...old, ...changes };
  const tier = changes.render_quality;
  const picked = typeof tier === 'string' && Object.hasOwn(QUALITY_TIERS, tier);
  const rows = QUALITY_KEYS.some((k) => changes[k] !== undefined && (picked || changes[k] !== old[k]));
  if (picked && !rows) return { ...next, ...QUALITY_TIERS[tier as QualityTier] };
  return rows ? { ...next, render_quality: picked ? tierOf(next) : 'custom' } : next;
}
