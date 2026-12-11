// What a session jump can do on each platform: the JumpPlan kinds it carries out, where Claude Desktop keeps its sessions,
// how the helper brings an app or a process forward, and the AppleScript that runs a command in Terminal.
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ShellPlatform } from '../../common/config.ts';
import type { JumpPlan } from '../../common/session-jump.ts';
import { windowsFolders } from './index.ts';

const MAC_KINDS: ReadonlySet<JumpPlan['kind']> = new Set(['desktop', 'tmux', 'wezterm', 'kitty', 'terminalTTY', 'iTermTTY', 'ghostty',
  'activateBundle', 'activatePid']);
// The terminals' plans run macOS paths or AppleScript; a Windows session falls back to its app or its pid's console.
const WINDOWS_KINDS: ReadonlySet<JumpPlan['kind']> = new Set(['desktop', 'activateBundle', 'activatePid']);

/** The JumpPlan kinds `platform` carries out. */
export function jumpKinds(platform: ShellPlatform): ReadonlySet<JumpPlan['kind']> {
  return platform === 'windows' ? WINDOWS_KINDS : MAC_KINDS;
}

/** Where Claude Desktop keeps its Claude Code session records. */
export function desktopSessionsDir(platform: ShellPlatform, env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
  return platform === 'windows' ? join(windowsFolders(env, home).appData, 'Claude', 'claude-code-sessions')
    : join(home, 'Library/Application Support/Claude/claude-code-sessions');
}

/** How the helper brings a session forward: an app by its bundle id (macOS) or among the running processes by exe name and
 *  install folder (Windows); a pid as its or its nearest ancestor's app (macOS) or by its console's window (Windows). */
export function jumpActivation(platform: ShellPlatform): { app: 'bundleId' | 'process'; pid: 'ancestors' | 'console' } {
  return platform === 'windows' ? { app: 'process', pid: 'console' } : { app: 'bundleId', pid: 'ancestors' };
}

/** Terminal runs `command` the user confirmed. */
export function runInTerminalScript(command: string): string {
  const quoted = command.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `tell application "Terminal"\nactivate\ndo script "${quoted}"\nend tell`;
}

/** The AppleScript error number at the end of osascript's error line (`… (-1743)`), or null. */
export function appleScriptError(line: string): number | null {
  const m = /\((-?\d+)\)\s*$/.exec(line);
  return m ? Number(m[1]) : null;
}
