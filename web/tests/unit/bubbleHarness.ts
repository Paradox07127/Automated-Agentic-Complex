import type { DesktopState } from '../../src/bridge/protocol';

export const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  hidden: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1, backoff: null }, avatar: { state: 'running', pid: 2, backoff: null }, voice: 'on' }, plugins: ['light_ai'], ...extra,
});

/** The bodies the bubble posted to agentd's `/desktop/inbox/unread`, one call each, read from a pass-through spy. */
export const unreadCalls = (request: { mock: { calls: unknown[][] } }) => ({
  get mock() {
    return { calls: request.mock.calls.filter((c) => c[1] === '/desktop/inbox/unread').map((c) => [c[2]]) };
  },
});
