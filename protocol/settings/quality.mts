import { SETTINGS } from './settings.generated.mts';

// Each preset is an atomic edit. Only these rows reset when picking one.
export const QUALITY_TIERS = {
  ultra: { render_aa: 'ssaa', render_shadow: '2048', render_ground_shadow: 'cast', render_sharpen: 0,
    render_scale: 1, render_model_detail: '100', render_texture_limit: '0', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  high: { render_aa: 'taa', render_shadow: '1024', render_ground_shadow: 'cast', render_sharpen: 0,
    render_scale: 1, render_model_detail: '100', render_texture_limit: '0', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  medium: { render_aa: 'taa', render_shadow: '512', render_ground_shadow: 'contact', render_sharpen: 0,
    render_scale: 0.85, render_model_detail: '100', render_texture_limit: '1024', render_self_shadow: true, render_extra_lights: true, render_bloom: true, render_particles: true },
  low: { render_aa: 'smaa', render_shadow: '512', render_ground_shadow: 'off', render_sharpen: 0,
    render_scale: 0.85, render_model_detail: '75', render_texture_limit: '1024', render_self_shadow: true, render_extra_lights: true, render_bloom: false, render_particles: false },
  light: { render_aa: 'off', render_shadow: '512', render_ground_shadow: 'off', render_sharpen: 0,
    render_scale: 0.5, render_model_detail: '50', render_texture_limit: '512', render_self_shadow: true, render_extra_lights: true, render_bloom: false, render_particles: false },
} satisfies Record<string, Record<string, boolean | string | number>>;
type QualityKey = keyof typeof QUALITY_TIERS.high;
/** The presets' config keys by row id. */
export const QUALITY_ROWS = Object.fromEntries(SETTINGS.filter((s) => s.key in QUALITY_TIERS.high).map((s) => [s.id, s.key as QualityKey]));

export type QualityTier = keyof typeof QUALITY_TIERS;
export function qualityPreset(value: unknown) {
  return typeof value === 'string' && Object.hasOwn(QUALITY_TIERS, value) ? QUALITY_TIERS[value as QualityTier] : null;
}
