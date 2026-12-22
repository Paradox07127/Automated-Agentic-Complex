// avatar.details as text: the render card's folded key-value list.
import type { AvatarDetails } from '../../bridge/protocol';
import i18next from '../../i18n';

const SUSPENDED = ['system_sleep', 'screen_sleep', 'session_inactive', 'switching'] as const;
const isSuspended = (code: string): code is (typeof SUSPENDED)[number] => (SUSPENDED as readonly string[]).includes(code);

/** 画面暂停中 with its reason when the host gave a known one. */
export const suspendedText = (code: string): string =>
  isSuspended(code) ? i18next.t('diag:host.pausedFor', { reason: i18next.t(`diag:host.suspend.${code}`) }) : i18next.t('diag:host.paused');

const UNSUPPORTED = ['ssaa', 'temporal_aa'] as const;
const isUnsupported = (k: string): k is (typeof UNSUPPORTED)[number] => (UNSUPPORTED as readonly string[]).includes(k);

/** The settings not applied in words; without temporal anti-aliasing she is drawn at 2x, which is why ssaa is listed with it. */
export const unsupportedText = (keys: readonly string[]): string =>
  keys
    .filter((k) => !(k === 'ssaa' && keys.includes('temporal_aa')))
    .map((k) => (isUnsupported(k) ? i18next.t(`diag:host.unsupportedSetting.${k}`) : k))
    .join(i18next.t('appCommon:listSeparator'));

export const rendererName =(r: string | null): string => (r == null ? i18next.t('common:status.unknown') : r === 'metal' ? 'Metal' : r);

/** Every reported value, one `名称  值` line each; long ones (build, errors) live only here. */
export function detailRaw(d: AvatarDetails): string {
  const t = i18next.t;
  const rows: Array<[string, string]> = [
    [t('diag:host.renderer'), rendererName(d.renderer)],
    [t('diag:host.build'), d.build ?? '—'],
  ];
  const p = d.pipeline;
  if (p) {
    const look = { character: p.character, appearance: p.appearance };
    rows.push([t('diag:host.character'), p.fallbackRequested ? t('diag:host.characterFallback', { ...look, fallback: p.fallbackRequested }) : t('diag:host.characterValue', look)]);
    rows.push([t('diag:host.quality'), t('diag:host.qualityValue', { ssaa: p.ssaa, shadow: p.shadowResolution, outline: p.outline })]);
    if (p.unsupported.length) rows.push([t('diag:host.unsupported'), unsupportedText(p.unsupported)]);
    rows.push([t('diag:host.fps'), p.suspended != null ? suspendedText(p.suspended) : t('diag:host.fpsValue', { target: p.fpsTarget, requested: p.fpsRequested })]);
    rows.push([t('diag:host.vram'), `${Math.round(p.gpuAllocatedMB)} MB`]);
    rows.push([t('diag:host.framesSubmitted'), String(p.framesSubmitted)]);
    rows.push([t('diag:host.motion'), p.clip ?? '—']);
    if (p.error) rows.push([t('diag:host.lastError'), p.error]);
  }
  const at = d.placement;
  rows.push([t('diag:host.position'), at ? `${Math.round(at.x)}, ${Math.round(at.y)}` : '—']);
  rows.push([t('diag:host.size'), at ? `${at.scale.toFixed(2)}×` : '—']);
  // A CJK name pads with full-width spaces, a Latin one with plain spaces, so the values line up in either.
  const w = Math.max(6, ...rows.map(([k]) => k.length + 1));
  return rows.map(([k, v]) => `${k.padEnd(w, /[^\x00-\x7f]/.test(k) ? '　' : ' ')}${v}`).join('\n');
}

/** Whether the host reported anything worth a card. */
export const hasDetails = (d: AvatarDetails | null | undefined): d is AvatarDetails => d != null && (d.renderer != null || d.pipeline != null);
