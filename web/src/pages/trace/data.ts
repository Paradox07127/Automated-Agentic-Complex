import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { get, seg } from '../../bridge/agentd';
import type { TraceTurnResponse } from '../../bridge/agentd-routes.generated';
import { appNow } from '../../bridge/clock';
import { useDeskConversations } from '../../data/conversations';
import { isoWithOffset, type VisualStateKey, type WireConversation } from '../../domain';
import { DAY } from '../../domain/units';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import type { WireRunItem, WireTraceTurn } from '../../domain/wire';
import i18next, { intlLocale } from '../../i18n';

/** `/trace/turns/{id}?with_text=1` event: `text` holds the full text of the fields the store keeps (TEXT_MAX). */
export type TextEvent = TraceTurnResponse['events'][number];

/** What a pane of the page draws. */
export type ReadStatus = 'ok' | 'loading' | 'empty' | 'error';

/** trace_store.py PAGE_MAX. */
const ROW_LIMIT = 200;

/** `/trace/turns` of the last 24 h by turn_id. */
export function useTraceRows() {
  return useQuery({
    queryKey: ['chat-trace-rows'],
    queryFn: async (): Promise<Map<string, WireTraceTurn>> => {
      const { turns } = await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(isoWithOffset(appNow() - DAY))}&limit=${ROW_LIMIT}`);
      // The API lists newest first. Keep the same row that an exact turn_id lookup returns.
      const rows = new Map<string, WireTraceTurn>();
      for (const r of turns) if (!rows.has(r.turn_id)) rows.set(r.turn_id, r);
      return rows;
    },
    staleTime: 30_000,
  });
}

export function useTraceRow(id: string | null, by: 'turn_id' | 'trace_id', enabled = true) {
  return useQuery({
    queryKey: ['trace-exact', by, id],
    queryFn: async () => (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?${by}=${encodeURIComponent(id ?? '')}&limit=1`)).turns[0] ?? null,
    enabled: enabled && id != null,
    staleTime: 5_000,
  });
}

export function useTurnEvents(row: WireTraceTurn | null) {
  return useQuery({
    queryKey: ['trace-turn-text', row?.trace_id ?? null],
    queryFn: () => get<TraceTurnResponse>(`/trace/turns/${seg(row?.trace_id ?? '')}?with_text=1`),
    enabled: row != null,
    staleTime: 3_000,
  });
}

/** The ledger's items of the turn's run (the run id is the turn id), read again as agentd keeps each one of a run under way; none for a turn without a run. */
export function useTurnItems(row: WireTraceTurn | null, enabled: boolean) {
  const qc = useQueryClient();
  const run = enabled && row?.result === 'open' ? row.turn_id : null;
  useEffect(() => {
    if (run === null) return;
    const read = () => void qc.invalidateQueries({ queryKey: ['chat-run-items', run] });
    return getBridge().feed.subscribe((e) => {
      if (e.event !== 'agent_item') return;
      const item = JSON.parse(e.data) as { run_id: string; status: string };
      if (item.run_id === run && item.status !== 'delta') read();
    }, read);
  }, [qc, run]);
  return useQuery({
    queryKey: ['chat-run-items', row?.turn_id ?? null],
    queryFn: async () => (await get<{ items: WireRunItem[] }>(`/agent/runs/${seg(row?.turn_id ?? '')}/items`)).items,
    enabled: enabled && row != null,
    staleTime: 5_000,
  });
}

// Module-level, so the shared read keeps its selection between renders.
const titles = (rows: WireConversation[]) => new Map(rows.map((c) => [c.id, c.title]));

export const useConvTitles = (enabled: boolean) => useDeskConversations({ enabled, staleTime: 60_000, select: titles });

type SrcWord = 'text' | 'voice' | 'desktop' | 'gift' | 'proactive' | 'tap' | 'background';
export const SRC_WORD: Readonly<Record<string, SrcWord>> = {
  text: 'text', voice: 'voice', desktop: 'desktop', quick: 'desktop', gift: 'gift', proactive: 'proactive', announce: 'proactive', ritual: 'proactive',
  tap: 'tap', background: 'background',
};
export const srcLabel = (s: string) => i18next.t(`trace:source.${SRC_WORD[s] ?? 'text'}`);

/** Her cue (agentd brain/persona.py `cue`) opens a turn's text with `<event `: no one said it, so the turn goes by its source's word. */
export const isCue = (text: string) => text.startsWith('<event ');
export const headTitle = (r: Pick<WireTraceTurn, 'head' | 'len'>) =>
  r.head && !isCue(r.head) ? `${r.head}${(r.len ?? 0) > r.head.length ? '…' : ''}` : null;

export type SrcGroup = 'all' | 'user' | 'proactive' | 'tap' | 'background';
export const SRC_GROUPS: readonly SrcGroup[] = ['all', 'user', 'proactive', 'tap', 'background'];
export const srcGroupLabel = (g: SrcGroup) => i18next.t(`trace:srcGroup.${g}`);
export function groupOf(s: string): Exclude<SrcGroup, 'all'> {
  const w = SRC_WORD[s];
  return w === 'background' || w === 'tap' || w === 'proactive' ? w : 'user';
}

export type Shape = 'ok' | 'fail' | 'cut' | 'run' | 'wait' | 'skip' | 'text' | 'unk';
export const shapeLabel = (s: Shape) => i18next.t(`trace:shape.${s}`);
export const LAMP: Readonly<Record<Shape, VisualStateKey>> = { ok: 'done', fail: 'failed', cut: 'interrupted', run: 'running', wait: 'awaiting_approval', skip: 'skipped', text: 'idle', unk: 'warning' };
export function shapeOf(r: Pick<WireTraceTurn, 'result' | 'turn_state'>): Shape {
  if (r.turn_state === 'waiting_user') return 'wait';
  switch (r.result) {
    case 'ok':
    case 'completed':
      return 'ok';
    case 'failed':
      return 'fail';
    case 'interrupted':
      return 'cut';
    case 'open':
      return 'run';
    case 'skipped':
    case 'blocked':
      return 'skip';
    case 'text_generated':
      return 'text';
    default:
      return 'unk';
  }
}
/** A turn's words: one the user stopped reads 已取消, as the chat says. */
export const turnLabel = (r: Pick<WireTraceTurn, 'result' | 'turn_state'>) =>
  shapeOf(r) === 'cut' && r.turn_state === 'cancelled' ? i18next.t('common:status.canceled') : shapeLabel(shapeOf(r));

export type ResFilter = 'all' | 'fail' | 'cut' | 'live';
export const inFilter = (f: ResFilter, s: Shape) => f === 'all' || (f === 'fail' ? s === 'fail' : f === 'cut' ? s === 'cut' || s === 'unk' : s === 'run' || s === 'wait');

const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const pad = (n: number, w: number) => String(n).padStart(w, '0');
export const clockOf = (t: number, ms = false) => `${formatClock(t, { seconds: true })}${ms ? `.${pad(new Date(t).getMilliseconds(), 3)}` : ''}`;
export const dayOf = (t: number) => {
  const d = new Date(t);
  return i18next.t('trace:date.day', { month: d.getMonth() + 1, date: d.getDate(), weekday: i18next.t(`trace:date.weekday.${WEEK[d.getDay()]!}`) });
};
export const hourOf = (t: number) => {
  const d = new Date(t);
  return i18next.t('trace:date.hour', { month: d.getMonth() + 1, date: d.getDate(), hour: pad2(d.getHours()) });
};
export const no4 = (n: number) => pad(n, 4);

export const fmtK = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString(intlLocale()));
