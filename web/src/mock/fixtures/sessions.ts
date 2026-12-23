import type { Session } from '../../domain';
import { fromSession } from '../../domain/adapt';
import { at } from './clock';
import { S_5E10, S_9A41, S_C07A, S_D0C2 } from './ids';
import { WIRE_SESSIONS } from './wire/work';

export const SESSIONS: Session[] = WIRE_SESSIONS.map(fromSession);

/** The foreground run of T1 as desktop_presence.py's `role` has it. */
export const PRESENCE_ROLE = { state: 'running_tool' as const, run_id: 'run-8d03', since: at(14, 31, 30), doing: '工具执行中' };

/** desktop_presence.py `_status` of each SESSIONS row. */
export const SESSION_STATUS: Readonly<Record<string, string>> = {
  [S_5E10]: 'needs_you',
  [S_9A41]: 'running',
  [S_D0C2]: 'running',
  [S_C07A]: 'needs_you',
};
