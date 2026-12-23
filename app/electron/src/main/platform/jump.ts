// Where Claude Desktop keeps its sessions, and the AppleScript error number of a failed osascript.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { windowsFolders } from './index.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** Where Claude Desktop keeps its Claude Code session records. */
export function desktopSessionsDir(platform: ShellPlatform, env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
  return platform === 'windows' ? join(windowsFolders(env, home).appData, 'Claude', 'claude-code-sessions')
    : join(home, 'Library/Application Support/Claude/claude-code-sessions');
}

/** The AppleScript error number at the end of osascript's error line (`… (-1743)`), or null. */
export function appleScriptError(line: string): number | null {
  const m = /\((-?\d+)\)\s*$/.exec(line);
  return m ? Number(m[1]) : null;
}
