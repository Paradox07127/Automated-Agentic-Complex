import type { Session } from '../../domain';
import { fromSession } from '../../domain/adapt';
import { at } from './clock';
import { WIRE_SESSIONS } from './wire/work';

export const SESSIONS: Session[] = WIRE_SESSIONS.map(fromSession);

/** The foreground run of T1 as desktop_presence.py's `role` has it. */
export const PRESENCE_ROLE = { state: 'running_tool' as const, run_id: 'run-8d03', since: at(14, 31, 30), tool: null };
