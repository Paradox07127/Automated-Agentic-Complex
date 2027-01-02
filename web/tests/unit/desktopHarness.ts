import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopPresenceResponse } from '../../src/bridge/agentd-routes.generated';
import type { AgentdResponse, DesktopAnchor, DesktopCommand, DesktopState, PointerState, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import type { DesktopPresence } from '../../src/surfaces/desktop/tags/presence';

type Answer = AgentdResponse<unknown> | (() => Promise<AgentdResponse<unknown>>);

const READS: Record<string, unknown> = {
  '/stack': { cards: [], notes: [], now: 0 },
  '/character/runtime': { web: { search_via: 'kernel' }, routes: { chat: { ready: true, error: null } } },
};

export const state = (extra: Partial<DesktopState> = {}): DesktopState => ({
  freeRoam: false, quiet: false, quietUntil: null, dock: { open: false, side: 'right', compact: false }, hidden: false, gpuLoad: null, tts: 'off', character: null, characters: [], hotkeys: {},
  pips: { voice: 'on' }, plugins: ['light_ai'], ...extra,
});

/** `pending` of agentd's `/desktop/presence`, nothing waiting but `rows`. */
export const pendingOf = (rows: Partial<DesktopPresenceResponse['pending']>): DesktopPresenceResponse['pending'] => ({
  questions: [], approvals: [], questions_more: 0, approvals_more: 0, reminders: [], waiting: 0, ...rows,
});

/** The shell and agentd a desktop page runs against: `push` is what they send it, `answers` what agentd replies by
 *  `METHOD /path` (200 otherwise), `posted` the bodies it got. The page installs its listeners when it mounts. */
export function desktopHarness(hash: string, answers: Record<string, Answer> = {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = hash;
  const tap = <T>(target: object, name: string) => {
    const listeners = new Set<(v: T) => void>();
    vi.spyOn(target as Record<string, (cb: (v: T) => void) => () => void>, name).mockImplementation((cb) => (listeners.add(cb), () => void listeners.delete(cb)));
    return (...values: T[]) => act(async () => values.forEach((v) => listeners.forEach((cb) => cb(v))));
  };
  const feed = tap<StreamEvent>(bridge.feed, 'subscribe');
  const cards = tap<StackPayload>(bridge.stack, 'onCards');
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path) => {
    const answer = answers[`${method} ${path}`] ?? { status: 200, body: READS[path] ?? {} };
    return typeof answer === 'function' ? answer() : answer;
  });
  const event = (name: string, data: Record<string, unknown>): StreamEvent => ({ event: name, id: null, data: JSON.stringify(data) });
  const line = (id: string, text: string, extra: Record<string, unknown> = {}) =>
    event('line', { line_id: id, text_delta: text, final: false, cancelled: false, error: null, lane: 'character', reason: null, ...extra });
  return {
    bridge,
    // In the app this opens a second window. Only the browser demo navigates the panel itself.
    openMain: vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {}),
    posted: (path: string) => request.mock.calls.filter(([method, p]) => method === 'POST' && p === path).map((c) => c[2]),
    push: {
      state: tap<DesktopState>(bridge.desktop, 'onState'),
      presence: tap<DesktopPresence>(bridge.desktop, 'onPresence'),
      command: tap<DesktopCommand>(bridge.desktop, 'onCommand'),
      anchor: tap<DesktopAnchor>(bridge.window, 'onAnchor'),
      pointer: tap<PointerState>(bridge.window, 'onPointer'),
      cards: (...list: StackPayload['cards']) => cards({ now: 0, cards: list }),
      event: (name: string, data: Record<string, unknown> = {}, id: string | null = null) => feed({ ...event(name, data), id }),
      /** The user's turn as agentd accepts it: she thinks. */
      accepted: (id: string, conversation: string | null = null) => feed(event('turn_accepted', { line_id: id, conversation_id: conversation, side: false })),
      line: (id: string, text: string, extra?: Record<string, unknown>) => feed(line(id, text, extra)),
      /** Whole lines that arrive within one render. */
      lines: (...list: [id: string, text: string][]) => feed(...list.map(([id, text]) => line(id, text, { final: true }))),
    },
  };
}
