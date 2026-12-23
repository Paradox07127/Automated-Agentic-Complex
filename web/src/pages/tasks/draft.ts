// The editor's draft: dispatch a role task or coding session now, or create / edit a schedule.
import type { PickedHandle } from '../../bridge/protocol';
import type { Schedule, ScheduleTrigger } from '../../domain/schedules';
import type { CreateKind } from './params';
import type { SchedulePayload } from './schedules';

export interface EditDraft {
  /** The schedule being edited; null for a new one or a dispatch. */
  scheduleId: string | null;
  when: 'now' | 'repeat';
  type: 'role' | 'code';
  title: string;
  /** 要求 now, 指令 for a schedule. */
  brief: string;
  artifact: string;
  sections: string;
  agent: 'claude' | 'codex';
  cwd: PickedHandle | null;
  /** own.py MODES. */
  mode: 'read_only' | 'workspace_write';
  scopeId: string | null;
  /** A new role task's goal (`goal_id`). */
  goalId: string | null;
  conversationId: string | null;
  trig: ScheduleTrigger['kind'];
  at: string;
  weekdays: number[];
  weekday: number;
  target: 'claude' | 'codex' | null;
  project: string;
}

const BASE: Omit<EditDraft, 'when' | 'type'> = {
  scheduleId: null,
  title: '',
  brief: '',
  artifact: '',
  sections: '',
  agent: 'claude',
  cwd: null,
  mode: 'read_only',
  scopeId: null,
  goalId: null,
  conversationId: null,
  trig: 'daily',
  at: '18:30',
  weekdays: [1, 2, 3, 4, 5],
  weekday: 5,
  target: null,
  project: '',
};

/** A fresh draft; `title` prefills 再派一次. */
export function newDraft(kind: CreateKind, title = ''): EditDraft {
  return { ...BASE, when: kind === 'sched' ? 'repeat' : 'now', type: kind === 'code' ? 'code' : 'role', title };
}

export function draftFromSchedule(s: Schedule): EditDraft {
  const t = s.trigger;
  return {
    ...BASE,
    scheduleId: s.schedule_id,
    when: 'repeat',
    type: 'role',
    title: s.title,
    brief: s.instruction,
    scopeId: s.scope_id,
    conversationId: s.conversation_id,
    trig: t.kind,
    at: t.kind === 'session_done' ? BASE.at : t.at,
    weekdays: t.kind === 'daily' ? [...t.weekdays] : BASE.weekdays,
    weekday: t.kind === 'weekly' ? t.weekday : BASE.weekday,
    target: t.kind === 'session_done' ? t.target : null,
    project: t.kind === 'session_done' ? (t.project ?? '') : '',
  };
}

export const triggerOf = (d: EditDraft): ScheduleTrigger =>
  d.trig === 'session_done' ? { kind: d.trig, target: d.target, project: d.project.trim() || null }
  : d.trig === 'weekly' ? { kind: d.trig, at: d.at, weekday: d.weekday }
  : { kind: d.trig, at: d.at, weekdays: d.weekdays };

export const schedulePayload = (d: EditDraft): SchedulePayload => ({ title: d.title.trim(), instruction: d.brief.trim(), trigger: triggerOf(d), scope_id: d.scopeId, conversation_id: d.conversationId });
