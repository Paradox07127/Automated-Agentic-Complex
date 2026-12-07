import { useLayoutEffect, type RefObject } from 'react';
import type { AvatarAction } from '../../bridge';
import i18next from '../../i18n';
import { useCompactScene } from './compact';
import type { Toast } from '../../features/character/feedback';
import type { Pane } from './Operator';

/** What the page under the scene lays the room out by: the stage's action bar and the compact layout. */
export interface SceneReport {
  deck: boolean;
  compact: boolean;
}

/** Detail panel width per view: one width for every section. */
export const PANEL: Record<Exclude<Pane, 'overview' | 'manage'>, 'wide'> = {
  motion: 'wide',
  chain: 'wide',
  look: 'wide',
  import: 'wide',
  voice: 'wide',
};

/** First motion worth showing: not required, playable, present. */
export const firstPick = (actions: AvatarAction[]) => actions.find((a) => !a.requiredReason && a.playable !== false && !a.missing)?.id ?? actions[0]?.id ?? '';

export const failed = (what: string, toast: Toast) => (e: unknown) => {
  const code = (e as { code?: string } | null)?.code;
  toast(i18next.t('character:scene.failed', { what, reason: i18next.t(code === 'not_implemented' ? 'features:character.notSupported' : 'features:character.rendererNoResponse') }), { severity: 'danger' });
};

/** Tells `report` the drawn scene's deck and whether `scene` is compact, before paint so the room moves with the stage. */
export function useSceneReport(scene: RefObject<HTMLElement | null>, deck: boolean, report: ((s: SceneReport) => void) | undefined) {
  const compact = useCompactScene(scene);
  useLayoutEffect(() => report?.({ deck, compact }), [deck, compact, report]);
}
