// 对话轮次's reads beside the turn rows (chat/useTurnData.ts): the exact row a link names, one turn's events with their text, its run items, the
// conversation titles; and the words the list and the detail share.
import { useQuery } from '@tanstack/react-query';
import { get, seg } from '../../bridge/agentd';
import type { TraceEvent } from '../../bridge/traceEvents';
import { readConversations } from '../../data/conversations';
import type { VisualStateKey } from '../../domain';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import type { WireRunItem, WireTraceTurn } from '../../domain/wire';
import i18next, { intlLocale } from '../../i18n';
import type { ChatDemoSource } from '../chat/demoTypes';

/** `/trace/turns/{id}?with_text=1` event: `text` holds the full text of the fields the store keeps (TEXT_MAX). */
export type TextEvent = TraceEvent & { text?: Record<string, unknown> };

/** A saved link can name a turn outside the recent list. Ask the store for that exact row. */
export function useTraceRow(id: string | null, by: 'turn_id' | 'trace_id', enabled = true) {
  return useQuery({
    queryKey: ['trace-exact', by, id],
    queryFn: async () => (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?${by}=${encodeURIComponent(id ?? '')}&limit=1`)).turns[0] ?? null,
    enabled: enabled && id != null,
    staleTime: 5_000,
  });
}

export function useTurnEvents(row: WireTraceTurn | null, src: ChatDemoSource | null) {
  return useQuery({
    queryKey: ['trace-turn-text', row?.trace_id ?? null, src ? 'demo' : 'live'],
    queryFn: async (): Promise<{ events: TextEvent[]; skew_ms?: Record<string, number> }> =>
      src ? { events: src.events[row?.trace_id ?? ''] ?? [] } : get(`/trace/turns/${seg(row?.trace_id ?? '')}?with_text=1`),
    enabled: row != null,
    staleTime: 3_000,
    refetchInterval: row?.result === 'open' ? 3_000 : false,
  });
}

/** The ledger's items of the turn's run (the run id is the turn id); none for a turn without a run. */
export function useTurnItems(row: WireTraceTurn | null, enabled: boolean) {
  return useQuery({
    queryKey: ['chat-run-items', row?.turn_id ?? null],
    queryFn: async () => (await get<{ items: WireRunItem[] }>(`/agent/runs/${seg(row?.turn_id ?? '')}/items`)).items,
    enabled: enabled && row != null,
    staleTime: 5_000,
    refetchInterval: row?.result === 'open' ? 3_000 : false,
  });
}

export function useConvTitles(enabled: boolean) {
  return useQuery({
    queryKey: ['trace-conv-titles'],
    queryFn: async () => new Map((await readConversations()).conversations.map((c) => [c.id, c.title])),
    enabled,
    staleTime: 60_000,
  });
}

/** Who started a turn, by `input.received` source. */
type SrcWord = 'text' | 'voice' | 'desktop' | 'gift' | 'proactive' | 'tap' | 'background';
export const SRC_WORD: Readonly<Record<string, SrcWord>> = {
  text: 'text', voice: 'voice', desktop: 'desktop', quick: 'desktop', gift: 'gift', proactive: 'proactive', announce: 'proactive', ritual: 'proactive',
  tap: 'tap', background: 'background',
};
export const srcLabel = (s: string) => i18next.t(`trace:source.${SRC_WORD[s] ?? 'text'}`);

/** Her cue (agentd brain/persona.py `cue`) opens a turn's text with `<event `: no one said it, so the turn goes by its source's word. */
export const isCue = (text: string) => text.startsWith('<event ');
/** A turn's opening words as its title; null for none or a cue. */
export const headTitle = (r: Pick<WireTraceTurn, 'head' | 'len'>) =>
  r.head && !isCue(r.head) ? `${r.head}${(r.len ?? 0) > r.head.length ? '…' : ''}` : null;

/** The list's source filter groups. */
export type SrcGroup = 'all' | 'user' | 'proactive' | 'tap' | 'background';
export const SRC_GROUPS: readonly SrcGroup[] = ['all', 'user', 'proactive', 'tap', 'background'];
export const srcGroupLabel = (g: SrcGroup) => i18next.t(`trace:srcGroup.${g}`);
export function groupOf(s: string): Exclude<SrcGroup, 'all'> {
  if (s === 'background') return 'background';
  if (s === 'tap') return 'tap';
  if (s === 'proactive' || s === 'announce' || s === 'ritual') return 'proactive';
  return 'user';
}

/** A turn's state as a shape and words. */
export type Shape = 'ok' | 'fail' | 'cut' | 'run' | 'wait' | 'skip' | 'text' | 'unk';
export const shapeLabel = (s: Shape) => i18next.t(`trace:shape.${s}`);
/** The lamp for a result; the words stay the page's own. */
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

/** The list's result filter. */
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

/** `12.9k` above ten thousand. */
export const fmtK = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString(intlLocale()));
