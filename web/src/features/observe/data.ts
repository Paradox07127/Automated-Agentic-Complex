import { get } from '../../bridge/agentd';
import type { TaskUnderstandingResponse } from '../../bridge/agentd-routes.generated';
import i18next from '../../i18n';
import { activityLabel, secToMs, type WireDiagState } from '../../domain';
import { errorText as recordErrorText } from '../error/recordError';

export const TASK_KEY = ['observe', 'task'] as const;

/** Runtime backends (integration.py available_backends). */
export const BACKEND: Readonly<Record<string, string>> = { claude_agent_sdk: 'Claude Agent SDK', codex: 'Codex', pi: 'Pi', get acp() { return i18next.t('settings:rows.acpAgent'); }, claude: 'Claude Code' };

export const isOne = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);

/** agentd daemon/constants.py CLEARABLE plus `lore`, which only the turn itself drops. */
const ITEMS = ['view', 'window_text', 'page', 'selection', 'lore'] as const;
/** agentd daemon/constants.py CLEARABLE: the kinds DELETE /context/items/{type} takes. */
const CLEARABLE: ReadonlySet<string> = new Set(['view', 'window_text', 'page', 'selection']);
export const itemLabel = (type: string) => i18next.t(isOne(ITEMS, type) ? `observe:now.item.${type}` : 'observe:now.item.other');

export interface NowData {
  activity: { code: string; label: string; corrected: boolean } | null;
  items: Array<{ type: string; label: string; clearable: boolean }>;
}

/** Null when the reply has no context block. */
export function nowOf(w: Partial<WireDiagState> | undefined): NowData | null {
  const c = w?.context;
  if (!c) return null;
  return {
    activity: c.activity && { code: c.activity.activity, label: activityLabel(c.activity.activity), corrected: c.activity.corrected },
    items: c.items.filter((i) => !i.expired).map(({ type }) => ({ type, label: itemLabel(type), clearable: CLEARABLE.has(type) })),
  };
}

export interface TaskGuess {
  id: string;
  revision: number;
  task: string;
  expiresAt: number;
}

/** The newest hypothesis still standing: agentd lists only live ones, newest first. */
export async function readTask(): Promise<TaskGuess | null> {
  const w = await get<TaskUnderstandingResponse>('/task-understanding');
  const h = w.available ? w.hypotheses[0] : undefined;
  return h ? { id: h.id, revision: h.revision, task: h.task, expiresAt: secToMs(h.expires_at) } : null;
}

export const errorText = (e: unknown): string => recordErrorText(e, ['observe:errors', 'memory:errors']);
