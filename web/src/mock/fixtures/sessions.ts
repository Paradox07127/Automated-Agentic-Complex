import type { Session } from '../../domain';
import { fromSession } from '../../domain/adapt';
import { at } from './clock';
import { S_5E10, S_9A41, S_C07A, S_D0C2 } from './ids';
import { WIRE_SESSIONS } from './wire/work';

/** `/sessions`. Overview writes「3 个会话 · 运行 1 · 等批准 1 · 空闲 1」for the ext ones. */
export const SESSIONS: Session[] = WIRE_SESSIONS.map(fromSession);

/** Presence role line (desktop_presence.py:63-68), mirrors the foreground run of T1. */
export const PRESENCE_ROLE = { state: 'running_tool' as const, phase: 'tool_started' as const, run_id: 'run-8d03', since: at(14, 31, 30), activity: '工具执行中' };

/** The `/desktop/presence` words agentd sends for each SESSIONS row, which has no tool or target. */
export const SESSION_PRESENCE: Readonly<Record<string, { status: string; activity: string; doing: string }>> = {
  [S_5E10]: { status: 'needs_you', activity: '待批准', doing: '待批准' },
  [S_9A41]: { status: 'running', activity: '工具执行中', doing: '工具执行中' },
  [S_D0C2]: { status: 'running', activity: '空闲', doing: '空闲' },
  [S_C07A]: { status: 'needs_you', activity: '待批准', doing: '待批准' },
};

/** Pause / quiet windows in ms, from `GET /state` observation (WIRE_OBSERVATION); null when not active. Demos set them. */
export const PAUSE = { paused_until: null as number | null, quiet_until: null as number | null };
