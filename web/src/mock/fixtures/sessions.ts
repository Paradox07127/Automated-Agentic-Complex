import type { Session } from '../../domain';
import { fromSession } from '../../domain/adapt';
import { at } from './clock';
import { S_5E10, S_C07A } from './ids';
import { WIRE_SESSIONS } from './wire/work';

export const SESSIONS: Session[] = WIRE_SESSIONS.map(fromSession);

/** The foreground run of T1 as desktop_presence.py's `role` has it. */
export const PRESENCE_ROLE = { state: 'running_tool' as const, run_id: 'run-8d03', since: at(14, 31, 30), tool: null };

/** The SESSIONS rows that wait on the user. */
export const SESSIONS_WAITING: readonly string[] = [S_5E10, S_C07A];
