// 观察页读的接口，按 agentd 发来的样子；逻辑从记忆页「她看到的」复制过来，不 import memory 目录。
import { useMemo } from 'react';
import { useRouterState } from '@tanstack/react-router';
import { BRIDGE_REFUSED, get, isConflict } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { callErrorText } from '../../domain/errorText';
import i18next from '../../i18n';
import { activityLabel, isoToMs, isoToMsOrNull, secToMs, type BlacklistField, type Fact, type WireBlacklist, type WireDiagState } from '../../domain';

export const KEY = {
  task: ['observe', 'task'],
  attention: ['observe', 'attention'],
  browser: ['observe', 'browser'],
} as const;

export const pageNow = appNow;

/** No native bridge: the fake bridge serves the mocks. */
export const isMock = (): boolean => window.agenticComplex == null;

/** Page-specific hash query next to the shell's demo flags. */
export function usePageParams(): URLSearchParams {
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return useMemo(() => new URLSearchParams(search), [search]);
}

/** task_understanding.py `context()`; both sources include hypothesis state and epoch-second timestamps. */
export interface WireTaskUnderstanding {
  available: boolean;
  reason: string | null;
  hypotheses: Array<{
    id: string;
    revision: number;
    state: string;
    created_at: number;
    expires_at: number;
    task: string;
    goal?: string;
    next_step?: string;
  }>;
}

export const readTask = () => get<WireTaskUnderstanding>('/task-understanding');

export function dayStart(day: string): number {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** The `ep` URL value: `{id}`, or `{id}@{YYYY-MM-DD}` when it came from a fact's evidence. */
export function parseEp(ep: string | null): { id: string; date: string | null } | null {
  if (!ep) return null;
  const [id = '', date] = ep.split('@');
  return { id, date: date ?? null };
}

/** agentd daemon/constants.py CLEARABLE plus `lore`, which only the turn itself drops. */
const ITEMS = ['view', 'window_text', 'page', 'selection', 'lore'] as const;
/** agentd daemon/constants.py CLEARABLE: the kinds DELETE /context/items/{type} takes. */
export const CLEARABLE: ReadonlySet<string> = new Set(['view', 'window_text', 'page', 'selection']);
const MODES = ['image', 'text', 'ocr'] as const;
const REASON_LABEL = {
  blacklisted: 'observe:now.reason.blacklisted',
  incognito: 'observe:now.reason.incognito',
  budget: 'observe:now.reason.budget',
  timeout: 'common:status.timedOut',
  paused: 'observe:now.reason.paused',
} as const;

const isOne = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);
const itemLabel = (type: string) => (isOne(ITEMS, type) ? i18next.t(`observe:now.item.${type}`) : i18next.t('observe:now.item.other'));
const modeLabel = (mode: string) => (isOne(MODES, mode) ? i18next.t(`observe:now.mode.${mode}`) : i18next.t('plugins:screen_reading'));
const reasonLabel = (reason: string | null | undefined) =>
  reason && Object.hasOwn(REASON_LABEL, reason) ? i18next.t(REASON_LABEL[reason as keyof typeof REASON_LABEL]) : i18next.t('observe:now.reason.other');

export interface ContextItem {
  type: string;
  label: string;
  clearable: boolean;
}

export interface ObsRequest {
  id: string;
  at: number;
  mode: string;
  ok: boolean;
  text: string;
}

export interface NowData {
  focus: { app: string; title: string; dwellS: number | null } | null;
  activity: { code: string; label: string; corrected: boolean } | null;
  items: ContextItem[];
  screenshots: {
    used: number;
    reserved: number;
    released: number;
    limit: number;
  } | null;
  recent: ObsRequest[];
}

/** Null when the reply has no context block. */
export function nowOf(w: Partial<WireDiagState> | undefined): NowData | null {
  const c = w?.context;
  if (!c) return null;
  return {
    focus: c.window?.app
      ? {
          app: c.window.app,
          title: c.window.title?.head ?? '',
          dwellS: w?.proactive?.focus?.dwell_s ?? null,
        }
      : null,
    activity: c.activity && {
      code: c.activity.activity,
      label: activityLabel(c.activity.activity),
      corrected: c.activity.corrected,
    },
    items: c.items
      .filter((i) => !i.expired)
      .map((i) => ({
        type: i.type,
        label: itemLabel(i.type),
        clearable: CLEARABLE.has(i.type),
      })),
    screenshots: w?.budget?.screenshots ?? null,
    recent: (w?.observation?.recent ?? []).map((r) => ({
      id: r.request_id,
      at: isoToMs(r.at),
      mode: r.mode,
      ok: r.state === 'ready',
      text: r.state === 'ready' ? modeLabel(r.mode) : i18next.t('observe:now.blocked', { reason: reasonLabel(r.reason) }),
    })),
  };
}

/** `observation.paused_until` as epoch ms. */
export const pausedUntilOf = (w: Partial<WireDiagState> | undefined): number | null => isoToMsOrNull(w?.observation?.paused_until);

export interface TaskGuess {
  id: string;
  revision: number;
  task: string;
  expiresAt: number | null;
}

/** The newest hypothesis still standing: agentd lists only live ones (active or corrected, unexpired), newest first. */
export function taskGuessOf(w: WireTaskUnderstanding | undefined): TaskGuess | null {
  const h = w?.available ? w.hypotheses.find((x) => x.state !== 'rejected') : undefined;
  return h
    ? {
        id: h.id,
        revision: h.revision,
        task: h.task,
        expiresAt: h.expires_at == null ? null : secToMs(h.expires_at),
      }
    : null;
}

/** Facts whose evidence cites this episode (`episode:{id}@{date}`). */
export const memoriesOf = (facts: ReadonlyArray<Fact>, id: string): Fact[] => facts.filter((f) => f.evidence.some((r) => r.startsWith(`episode:${id}@`)));

export type ExKind = 'app' | 'site' | 'title';
export interface ExRule {
  field: BlacklistField;
  kind: ExKind;
  value: string;
}

const KIND_OF: Record<BlacklistField, ExKind> = {
  bundle_ids: 'app',
  app_names: 'app',
  domains: 'site',
  title_patterns: 'title',
};
export const FIELD_OF: Record<ExKind, BlacklistField> = {
  app: 'app_names',
  site: 'domains',
  title: 'title_patterns',
};

export function rulesOf(b: WireBlacklist | undefined): ExRule[] {
  if (!b) return [];
  const fields: BlacklistField[] = ['app_names', 'bundle_ids', 'domains', 'title_patterns'];
  return fields.flatMap((field) => (b[field] ?? []).map((value) => ({ field, kind: KIND_OF[field], value })));
}

export const ruleLabel = (r: ExRule) => (r.kind === 'title' ? i18next.t('observe:rule.title', { value: r.value }) : r.value);

const reasons = (): Readonly<Record<string, string>> => ({
  unknown_fact: i18next.t('observe:errors.unknown_fact'),
  no_episodes: i18next.t('observe:errors.no_episodes'),
  unknown_episode: i18next.t('observe:errors.unknown_episode'),
  evidence_expired: i18next.t('observe:errors.evidence_expired'),
  task_understanding_unavailable: i18next.t('observe:errors.task_understanding_unavailable'),
  no_attention: i18next.t('observe:errors.no_attention'),
  invalid_range: i18next.t('observe:errors.invalid_range'),
  invalid_payload: i18next.t('observe:errors.invalid_payload'),
});

/** One short line for a failed request; never the raw JSON. */
export const errorText = (e: unknown): string =>
  callErrorText(e, {
    codes: reasons(),
    isConflict,
    bridgeRefused: BRIDGE_REFUSED,
    bridgeRefusedText: i18next.t('observe:errors.bridgeRefused'),
    fallback: (err) => i18next.t('observe:errors.rejected', { status: err.status }),
  });
