import { useLayoutEffect, type RefObject } from 'react';
import { type AvatarAction, getBridge } from '../../bridge';
import { shellReason } from '../../domain/errorText';
import { previewPlaced } from '../../features/character/usePreview';
import i18next from '../../i18n';
import { useCompactScene } from './compact';
import type { Toast } from '../../shell/feedback';

export const needsModel = (pane?: string | null) =>
  pane === 'look' || pane === 'motion' || pane === 'generate' || pane === 'mocap' || pane === 'mmd' || pane === 'chain';

export interface SceneReport {
  deck: boolean;
  compact: boolean;
}

/** The motion shown while none is picked: one she can play, rather not one she must have. */
export const firstPick = <R extends { a: AvatarAction }>(rows: R[]): R | undefined => {
  const playable = rows.filter(({ a }) => a.playable !== false && !a.missing);
  return playable.find(({ a }) => !a.requiredReason) ?? playable[0] ?? rows[0];
};

export const failed = (what: string, toast: Toast, about?: readonly string[]) => (e: unknown) => {
  toast(i18next.t('character:scene.failed', { what, reason: shellReason(e) }), { severity: 'danger', ...(about && { about }) });
};

/** Plays one of her motions in the preview, and says so when the preview is not there to play it. */
export const playMotion = async (id: string, toast: Toast) => {
  const placed = previewPlaced();
  const shown = await getBridge().avatar.preview.playGenerated(id);
  // The shell also answers false when the page left, or showed something else, while it fetched the motion.
  if (shown === false && !placed) toast(i18next.t('mmd:mocap.noStage'), { severity: 'warning' });
};

/** 显示角色. A hidden character has no renderer process: showing her starts it, a restart does nothing. */
export const showHer = (toast: Toast) => void getBridge().avatar.setVisible(true).catch(failed(i18next.t('character:name.show'), toast));

export function useSceneReport(scene: RefObject<HTMLElement | null>, deck: boolean, report: ((s: SceneReport) => void) | undefined) {
  const compact = useCompactScene(scene);
  useLayoutEffect(() => report?.({ deck, compact }), [deck, compact, report]);
}
