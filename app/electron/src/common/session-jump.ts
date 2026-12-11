// Feed commands and session jumps: where an external session runs, the
// most precise way to bring it to the front, and which app or session a feed command's target names.
import { isObject } from './json.ts';

/** Where an external session runs, as agentd saw it in the hook's environment (`SessionOrigin`). */
export interface SessionOrigin {
  /** tmux / terminal / desktop / unknown. */
  kind: string;
  termProgram: string | null;
  tty: string | null;
  tmuxPane: string | null;
  tmuxSocket: string | null;
  pid: number | null;
  entrypoint: string | null;
  bundleId: string | null;
  weztermPane: string | null;
  kittyWindowId: string | null;
  kittyListenOn: string | null;
}

/** The fields of a session the jump and the feed command read. */
export interface SessionInfo {
  sessionId: string;
  own: boolean;
  target: string;
  cwd: string | null;
  updatedAt: number;
  title: string | null;
  origin: SessionOrigin | null;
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

function field<T>(o: Record<string, unknown>, key: string, type: 'string' | 'number' | 'boolean', optional: true): T | null;
function field<T>(o: Record<string, unknown>, key: string, type: 'string' | 'number' | 'boolean', optional?: false): T;
function field<T>(o: Record<string, unknown>, key: string, type: 'string' | 'number' | 'boolean', optional = false): T | null {
  const v = o[key];
  if (optional && (v === undefined || v === null)) return null;
  if (typeof v !== type || (type === 'number' && !Number.isFinite(v))) throw new Error(`session ${key} is not a ${type}`);
  return v as T;
}

/** `GET /sessions`' `sessions` decoded: one that does not decode fails them all. */
export function parseSessions(body: unknown): SessionInfo[] {
  if (!isObject(body) || !Array.isArray(body.sessions)) throw new Error('no sessions array');
  return body.sessions.map((s): SessionInfo => {
    if (!isObject(s)) throw new Error('a session is not an object');
    field<string>(s, 'state', 'string');
    let origin: SessionOrigin | null = null;
    if (s.origin !== undefined && s.origin !== null) {
      if (!isObject(s.origin)) throw new Error('session origin is not an object');
      const o = s.origin, str = (key: string) => field<string>(o, key, 'string', true);
      const pid = field<number>(o, 'pid', 'number', true);
      if (pid !== null && !Number.isInteger(pid)) throw new Error('session origin pid is not an integer');
      origin = { kind: field<string>(o, 'kind', 'string'), termProgram: str('term_program'), tty: str('tty'), tmuxPane: str('tmux_pane'),
        tmuxSocket: str('tmux_socket'), pid, entrypoint: str('entrypoint'), bundleId: str('bundle_id'), weztermPane: str('wezterm_pane'),
        kittyWindowId: str('kitty_window_id'), kittyListenOn: str('kitty_listen_on') };
    }
    return { sessionId: field<string>(s, 'session_id', 'string'), own: field<boolean>(s, 'own', 'boolean'), target: field<string>(s, 'target', 'string'),
      cwd: field<string>(s, 'cwd', 'string', true), updatedAt: field<number>(s, 'updated_at', 'number'), title: field<string>(s, 'title', 'string', true),
      origin };
  });
}

const INT32_MAX = 2 ** 31 - 1;

/** The most precise way among the `kinds` the platform carries out to bring an external session's window to the front, or
 *  null if there is none (`jumpPlan`). */
export function jumpPlan(s: SessionInfo, kinds: ReadonlySet<JumpPlan['kind']>): JumpPlan | null {
  const o = s.origin;
  if (s.own || o === null) return null;
  const prefix = 'claude:';
  const plans: (JumpPlan | null)[] = [
    o.entrypoint === 'claude-desktop' || o.kind === 'desktop'
      ? { kind: 'desktop', cliSessionId: s.sessionId.startsWith(prefix) ? s.sessionId.slice(prefix.length) : s.sessionId } : null,
    o.tmuxSocket !== null && o.tmuxPane !== null ? { kind: 'tmux', socket: o.tmuxSocket, pane: o.tmuxPane } : null,
    o.weztermPane !== null ? { kind: 'wezterm', pane: o.weztermPane } : null,
    o.kittyListenOn !== null && o.kittyWindowId !== null ? { kind: 'kitty', listenOn: o.kittyListenOn, windowId: o.kittyWindowId } : null,
    o.termProgram === 'Apple_Terminal' && o.tty !== null ? { kind: 'terminalTTY', tty: o.tty } : null,
    o.termProgram === 'iTerm.app' && o.tty !== null ? { kind: 'iTermTTY', tty: o.tty } : null,
    o.termProgram === 'ghostty' && s.cwd !== null ? { kind: 'ghostty', cwd: s.cwd } : null,
    o.bundleId !== null ? { kind: 'activateBundle', bundleId: o.bundleId } : null,
    o.pid !== null && o.pid >= -INT32_MAX - 1 && o.pid <= INT32_MAX ? { kind: 'activatePid', pid: o.pid } : null,
  ];
  return plans.find((p) => p !== null && kinds.has(p.kind)) ?? null;
}
