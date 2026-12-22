/** The bodies the bubble posted to agentd's `/desktop/inbox/unread`, one call each, read from a pass-through spy. */
export const unreadCalls = (request: { mock: { calls: unknown[][] } }) => ({
  get mock() {
    return { calls: request.mock.calls.filter((c) => c[1] === '/desktop/inbox/unread').map((c) => [c[2]]) };
  },
});
