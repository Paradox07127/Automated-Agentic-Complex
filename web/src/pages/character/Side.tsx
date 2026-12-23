import { navigate } from '../../shell/nav';
import type { RailItem } from './Rail';

export const go = (to: Omit<Extract<Parameters<typeof navigate>[0], { page: 'character' }>, 'page'>) => navigate({ page: 'character', ...to });

export const goTo = (item: RailItem) => go(item === 'overview' ? {} : { pane: item });
