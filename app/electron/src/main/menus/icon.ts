import type { MenuBarIconState } from '../../common/menus.ts';

const SHARED: Partial<Record<MenuBarIconState, MenuBarIconState>> = { restarting: 'switching', meetingMode: 'quiet' };

/** The state's picture in app/electron/tray: 36 px high for 18 pt, black with the coverage as alpha. `square`, for the
 *  Windows notification area: the mark over a corner of the emblem, not beside it. */
export const iconFile = (state: MenuBarIconState, badge: number, square: boolean): string =>
  `${square ? 'square' : 'wide'}-${state === 'pendingApproval' ? `badge-${Math.min(badge, 10)}` : SHARED[state] ?? state}.png`;
