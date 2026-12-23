// Where an external session runs, and the most precise way to bring it to the front.

/** An agentd `GET /sessions` entry's fields the jump reads. agentd takes `origin` from the hook's environment and checks it
 *  (sessions/events.py `_origin`). */
export interface SessionInfo {
  session_id: string;
  own: boolean;
  cwd: string | null;
  origin: Record<'kind' | 'term_program' | 'tty' | 'tmux_pane' | 'tmux_socket' | 'entrypoint' | 'bundle_id' | 'wezterm_pane' | 'kitty_window_id'
    | 'kitty_listen_on', string | null> & { pid: number | null } | null;
}

export type JumpPlan =
  | { kind: 'desktop'; cliSessionId: string }
  | { kind: 'tmux'; socket: string; pane: string }
  | { kind: 'wezterm'; pane: string }
  | { kind: 'kitty'; listenOn: string; windowId: string }
  | { kind: 'terminalTTY'; tty: string }
  | { kind: 'iTermTTY'; tty: string }
  | { kind: 'ghostty'; cwd: string }
  | { kind: 'activateBundle'; bundleId: string }
  | { kind: 'activatePid'; pid: number };

/** The most precise way among the `kinds` the platform carries out, or null if there is none. */
export function jumpPlan(s: SessionInfo, kinds: ReadonlySet<JumpPlan['kind']>): JumpPlan | null {
  const o = s.origin;
  if (s.own || !o) return null;
  const plans: (JumpPlan | null | '')[] = [
    (o.entrypoint === 'claude-desktop' || o.kind === 'desktop') ? { kind: 'desktop', cliSessionId: s.session_id.replace(/^claude:/, '') } : null,
    o.tmux_socket && o.tmux_pane && { kind: 'tmux', socket: o.tmux_socket, pane: o.tmux_pane },
    o.wezterm_pane && { kind: 'wezterm', pane: o.wezterm_pane },
    o.kitty_listen_on && o.kitty_window_id && { kind: 'kitty', listenOn: o.kitty_listen_on, windowId: o.kitty_window_id },
    o.term_program === 'Apple_Terminal' && o.tty ? { kind: 'terminalTTY', tty: o.tty } : null,
    o.term_program === 'iTerm.app' && o.tty ? { kind: 'iTermTTY', tty: o.tty } : null,
    o.term_program === 'ghostty' && s.cwd ? { kind: 'ghostty', cwd: s.cwd } : null,
    o.bundle_id && { kind: 'activateBundle', bundleId: o.bundle_id },
    o.pid ? { kind: 'activatePid', pid: o.pid } : null,
  ];
  return plans.find((p): p is JumpPlan => !!p && kinds.has(p.kind)) ?? null;
}
