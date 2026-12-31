import { useLayoutEffect, type RefObject } from 'react';
import { type AvatarAction, getBridge } from '../../bridge';
import { shellReason } from '../../domain/errorText';
import i18next from '../../i18n';
import { useCompactScene } from './compact';
import type { Toast } from '../../shell/feedback';

export const needsModel = (pane?: string | null) =>
  pane === 'look' || pane === 'motion' || pane === 'generate' || pane === 'mocap' || pane === 'mmd' || pane === 'chain';

export interface SceneReport {
  deck: boolean;
  compact: boolean;
}

export const firstPick = (actions: AvatarAction[]) => actions.find((a) => !a.requiredReason && a.playable !== false && !a.missing)?.id ?? actions[0]?.id ?? '';

export const failed = (what: string, toast: Toast, about?: readonly string[]) => (e: unknown) => {
  toast(i18next.t('character:scene.failed', { what, reason: shellReason(e) }), { severity: 'danger', ...(about && { about }) });
};

/** 显示角色. A hidden character has no renderer process: showing her starts it, a restart does nothing. */
export const showHer = (toast: Toast) => void getBridge().avatar.setVisible(true).catch(failed(i18next.t('character:name.show'), toast));

export function useSceneReport(scene: RefObject<HTMLElement | null>, deck: boolean, report: ((s: SceneReport) => void) | undefined) {
  const compact = useCompactScene(scene);
  useLayoutEffect(() => report?.({ deck, compact }), [deck, compact, report]);
}
