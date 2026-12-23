// Where an external session runs, and how to bring that program to the front.

/** An agentd `GET /sessions` entry's fields the jump reads. agentd takes `origin` from the hook's environment and checks it
 *  (sessions/events.py `_origin`). */
export interface SessionInfo {
  session_id: string;
  own: boolean;
  origin: Record<'kind' | 'entrypoint' | 'bundle_id', string | null> & { pid: number | null } | null;
}

export type JumpPlan =
  | { kind: 'desktop'; cliSessionId: string }
  | { kind: 'activateBundle'; bundleId: string }
  | { kind: 'activatePid'; pid: number };

/** Null if the session tells nothing about where it runs. */
export function jumpPlan({ session_id, origin: o }: SessionInfo): JumpPlan | null {
  if (!o) return null;
  if (o.entrypoint === 'claude-desktop' || o.kind === 'desktop') return { kind: 'desktop', cliSessionId: session_id.replace(/^claude:/, '') };
  // macOS only. Before the pid: a tmux session's parents end at launchd, but its environment names the terminal.
  if (o.bundle_id) return { kind: 'activateBundle', bundleId: o.bundle_id };
  return o.pid ? { kind: 'activatePid', pid: o.pid } : null;
}
