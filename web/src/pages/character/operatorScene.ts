import { useLayoutEffect, type RefObject } from 'react';
import type { AvatarAction } from '../../bridge';
import { bridgeFailure, failureEntry, failureLine } from '../../domain/errorText';
import i18next from '../../i18n';
import { useCompactScene } from './compact';
import type { Toast } from '../../shell/feedback';

export interface SceneReport {
  deck: boolean;
  compact: boolean;
}

export const firstPick = (actions: AvatarAction[]) => actions.find((a) => !a.requiredReason && a.playable !== false && !a.missing)?.id ?? actions[0]?.id ?? '';

export const failureReason = (e: unknown): string => {
  const { code, detail } = bridgeFailure(e);
  // The shell writes a `failed` detail in the UI's language.
  if (code === 'failed' && detail) return detail;
  if (code === 'not_implemented') return i18next.t('features:character.notSupported');
  if (code === 'not_connected') return i18next.t('features:character.notOnDesktop');
  // Only the shared table: domain:errorText.code words some codes (`busy`, `timeout`) for chat.
  return code && failureEntry(code) ? failureLine({ code }) :i18next.t('features:character.rendererNoResponse');
};

export const failed = (what: string, toast: Toast) => (e: unknown) => {
  toast(i18next.t('character:scene.failed', { what, reason: failureReason(e) }), { severity: 'danger' });
};

export function useSceneReport(scene: RefObject<HTMLElement | null>, deck: boolean, report: ((s: SceneReport) => void) | undefined) {
  const compact = useCompactScene(scene);
  useLayoutEffect(() => report?.({ deck, compact }), [deck, compact, report]);
}
