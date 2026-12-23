import { BRIDGE_REFUSED, get, isConflict } from '../../bridge/agentd';
import type { TaskUnderstandingResponse } from '../../bridge/agentd-routes.generated';
import { callErrorText } from '../../domain/errorText';
import i18next from '../../i18n';
import { activityLabel, secToMs, type WireDiagState } from '../../domain';

export const TASK_KEY = ['observe', 'task'] as const;

export const isOne = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);

/** agentd daemon/constants.py CLEARABLE plus `lore`, which only the turn itself drops. */
const ITEMS = ['view', 'window_text', 'page', 'selection', 'lore'] as const;
/** agentd daemon/constants.py CLEARABLE: the kinds DELETE /context/items/{type} takes. */
export const CLEARABLE: ReadonlySet<string> = new Set(['view', 'window_text', 'page', 'selection']);
export const itemLabel = (type: string) => i18next.t(isOne(ITEMS, type) ? `observe:now.item.${type}` : 'observe:now.item.other');

export interface NowData {
  focus: { app: string; dwellS: number | null } | null;
  activity: { code: string; label: string; corrected: boolean } | null;
  items: Array<{ type: string; label: string; clearable: boolean }>;
}

/** Null when the reply has no context block. */
export function nowOf(w: Partial<WireDiagState> | undefined): NowData | null {
  const c = w?.context;
  if (!c) return null;
  return {
    focus: c.window?.app ? { app: c.window.app, dwellS: w.proactive?.focus?.dwell_s ?? null } : null,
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

export const errorText = (e: unknown): string =>
  callErrorText(e, {
    codes: {
      unknown_fact: i18next.t('observe:errors.unknown_fact'),
      no_episodes: i18next.t('observe:errors.no_episodes'),
      unknown_episode: i18next.t('observe:errors.unknown_episode'),
      evidence_expired: i18next.t('observe:errors.evidence_expired'),
      task_understanding_unavailable: i18next.t('observe:errors.task_understanding_unavailable'),
      no_attention: i18next.t('observe:errors.no_attention'),
      invalid_range: i18next.t('observe:errors.invalid_range'),
      invalid_payload: i18next.t('observe:errors.invalid_payload'),
    },
    isConflict,
    bridgeRefused: BRIDGE_REFUSED,
    bridgeRefusedText: i18next.t('observe:errors.bridgeRefused'),
    fallback: () => i18next.t('observe:errors.rejected'),
  });
