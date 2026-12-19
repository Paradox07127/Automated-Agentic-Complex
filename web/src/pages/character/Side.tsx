import { navigate } from '../../shell/nav';
import type { RailItem } from './Rail';

export const go = (to: Omit<Extract<Parameters<typeof navigate>[0], { page: 'character' }>, 'page'>) => navigate({ page: 'character', ...to });

/** Where each rail item goes. */
export const GO: Record<RailItem, () => void> = {
  overview: () => go({}),
  look: () => go({ pane: 'look' }),
  motion: () => go({ pane: 'motion' }),
  voice: () => go({ pane: 'voice' }),
  persona: () => go({ pane: 'persona' }),
};
