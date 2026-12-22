// Desktop stack card types the shell adds beside the domain cards (protocol.ts re-exports them), and the stack a desktop
// page shows: agentd's cards (`GET /stack`, feed `stack`) worded for the page, then the shell's own (`stack.onCards`).
import type { ApprovalOutcome, StackCard as DomainStackCard, StackHistoryEntry as DomainStackHistoryEntry, StackPayload as DomainStackPayload } from '../domain';
import i18next, { tKey } from '../i18n';
import { AgentdCallError, get, post, seg } from './agentd';
import type { StackResponse } from './agentd-routes.generated';
import { getBridge } from './index';
import type { BridgeError, Unsubscribe } from './protocol';

interface DesktopCardBase {
  id: string;
  /** Epoch ms on the stack clock. */
  at: number;
  collapsed?: boolean;
  receipt?: string;
  kind: 'notice';
  title: string;
  /** The domain notices' other fields, which these never carry. */
  body?: never;
  backoff?: never;
  task_id?: never;
}

/** One thing dropped on her (C3 `drop`): a file's absolute path, name and the handle a scope reads it by, a link, or a text; never a file's contents. */
export type DropItem = { kind: 'file'; path: string; name: string; handle: string } | { kind: 'url'; url: string } | { kind: 'text'; text: string };

/** The notice cards native raises itself (StackSource `setComputerUse`, `setVoiceHint`, `setAvatarLoading`, `addDrop`); 屏幕识读 is the domain `look` notice. */
export type DesktopStackCard =
  | (DesktopCardBase & {
      variant: 'computer';
      phase: 'observing' | 'executing' | 'verifying' | 'paused';
      target_app: string | null;
      target_title: string | null;
      action: string;
      scopes: string[];
    })
  | (DesktopCardBase & {
      variant: 'voice';
      /** `download_ask`, `downloading` and `download_failed` are the push-to-talk recognition model's or, as `voice-base`, the
       *  TTS base model's; `downloaded` only the former's. */
      phase: 'listening' | 'sent' | 'discarded' | 'downloading' | 'download_ask' | 'downloaded' | 'download_failed' | 'mic_denied';
      /** `voice-base`'s ask under Breeze without a model, whose models are on 功能 › 语音. */
      engine?: 'breeze';
      /** Transcript, sent text, why it was not sent, the 麦克风 notice, a model download's size and source, its line, that it
       *  is done or why it failed. */
      text?: string;
      elapsed_s?: number;
      fraction?: number;
      received_mb?: number;
      total_mb?: number;
    })
  | (DesktopCardBase & {
      variant: 'loading';
      phase: 'loading' | 'recovering' | 'failed';
      character?: string;
      /** `recovering`: when the supervisor tries again (epoch ms). */
      retry_at?: number;
      /** `failed`: the failure's code in protocol/errors/errors.json and its raw detail, where known. */
      code?: string;
      detail?: string;
    })
  | (DesktopCardBase & {
      variant: 'drop';
      items: DropItem[];
      /** Her side left items out or clipped a text. */
      truncated: boolean;
    });

/** A history row whose card may be a native one. */
export type StackHistoryEntry = Omit<DomainStackHistoryEntry, 'card'> & { card: DomainStackCard | DesktopStackCard };

/** Card set the stack receives: the domain cards and the native ones. */
export type StackPayload = Omit<DomainStackPayload, 'cards' | 'history'> & {
  cards: (DomainStackCard | DesktopStackCard)[];
  history: StackHistoryEntry[];
  /** The shell has lost agentd: the cards are the ones it raised itself. */
  offline?: boolean;
};

type Card = StackPayload['cards'][number];
type Json = Record<string, unknown>;

/** The reasons a `/tasks` result carries (agentd sessions/tasks.py and own.py) with words of their own; any other reads as `unknown`. */
const CODING_REASONS = new Set(['timeout', 'restart', 'cancelled', 'no_verify_cmd', 'not_started', 'invalid_verify_cmd']);
const RESUME_LIFE_MS = 60_000;

/** What this page knows of agentd's cards beyond agentd's view: the receipts of its own decisions, the resume notices it
 *  raised, and the ids agentd listed last (their steps go to agentd, any other card's to the shell). */
const settled = new Map<string, { receipt: string; outcome: ApprovalOutcome | null }>();
const local = new Map<string, Card>();
let agentdIds = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => { for (const w of watchers) w(); };

/** One of agentd's cards in the page's words: a question's and a review's origin line, a coding result's reason and a
 *  listed reminder's history title. */
function worded(card: Json): Json {
  const item = card.item as Json | undefined;
  if (card.kind === 'question' && item) {
    return { ...card, item: { ...item, source: i18next.t(item.interaction_kind === 'approval' ? 'appCommon:cards.approvalSource' : 'appCommon:cards.operator') } };
  }
  if (card.kind === 'review' && card.source === 'delivery' && item) {
    return { ...card, item: { ...item, source: i18next.t('appCommon:cards.taskSource', { title: (card.delivery as Json).title as string }) } };
  }
  if (card.kind === 'review' && card.source === 'coding' && typeof card.reason === 'string') {
    const summary = tKey(`appCommon:cards.coding.${CODING_REASONS.has(card.reason) ? card.reason : 'unknown'}`);
    return { ...card, summary, delivery: { ...(card.delivery as Json), summary } };
  }
  return card;
}

/** A card with the receipt of this page's own decision on it, where it has one. */
function withReceipt(card: Json): Json {
  const s = settled.get(card.id as string);
  if (!s) return card;
  return { ...card, receipt: s.receipt, ...(s.outcome && { outcome: s.outcome }) };
}

function wordedHistory(h: StackResponse['history'][number]): StackHistoryEntry {
  const title = h.card.id.startsWith('rem-') ? `${i18next.t('appCommon:stack.reminder')} · ${h.title}` : h.title;
  return { ...h, title, card: worded(h.card) as unknown as Card } as StackHistoryEntry;
}

/** Whether card `id` is agentd's (its steps go to agentd), else the shell's or this page's own. */
export const isAgentdCard = (id: string): boolean => agentdIds.has(id);

/** This page decided agentd's card `id`: it shows `receipt` (and `outcome` on an approval) until agentd drops it. */
export function settleCard(id: string, receipt: string, outcome: ApprovalOutcome['kind'] | null = null): void {
  settled.set(id, { receipt, outcome: outcome && { kind: outcome, at: Date.now(), text: receipt } });
  changed();
}

/** agentd saved a role approval's answer with `resume_required`: a notice for a minute that the main window continues it. */
export function addResumeNotice(requestId: string, jobId: string | null): void {
  const id = `resume-${requestId}`;
  local.set(id, { id, kind: 'notice', variant: 'resume', at: Date.now(), title: i18next.t('appCommon:stack.resumeNotice'), task_id: jobId != null ? `job:${jobId}` : null });
  changed();
  setTimeout(() => {
    if (local.delete(id)) changed();
  }, RESUME_LIFE_MS);
}

/** 收起 or put away: agentd's card at agentd, this page's own notice here, any other at the shell. */
export function collapseCard(id: string): Promise<void> {
  if (local.delete(id)) {
    changed();
    return Promise.resolve();
  }
  if (isAgentdCard(id)) return post<unknown>(`/stack/cards/${seg(id)}/collapse`, {}).then(() => undefined);
  return getBridge().stack.collapse(id);
}

/**
 * The desktop stack: agentd's cards first, worded and with this page's receipts, then its resume notices, then the shell's
 * own; the two histories merged newest first. While the shell has lost agentd (`offline`, or its `offline` error, which
 * also goes to `onError`) only the shell's own cards show.
 */
export function watchStack(cb: (p: StackPayload) => void, onError?: (e: BridgeError) => void): Unsubscribe {
  let native: StackPayload | null = null;
  let view: StackResponse | null = null;
  let alive = true;
  /** +1 at each read sent and each `stack` event: a read answers only while it is the newest. */
  let turn = 0;
  const emit = () => {
    if (!alive || native === null) return;
    const shown = native.offline ? null : view;
    agentdIds = new Set(shown?.cards.map((c) => c.id) ?? []);
    for (const id of settled.keys()) if (!agentdIds.has(id)) settled.delete(id);
    const theirs = (shown?.cards ?? []).map((c) => withReceipt(worded(c)) as unknown as Card);
    const history = [...(shown?.history ?? []).map(wordedHistory), ...native.history].sort((a, b) => b.at - a.at);
    cb({ ...native, cards: [...theirs, ...(native.offline ? [] : local.values()), ...native.cards], history });
  };
  const take = (body: unknown) => {
    view = body as StackResponse;
    emit();
  };
  const read = () => {
    const mine = ++turn;
    void get<StackResponse>('/stack?watched=1').then((body) => {
      if (mine === turn) take(body);
    }, (e: unknown) => {
      // Unreachable or refused: the shell's `offline` says so; the cards it gave last stay.
      if (!(e instanceof AgentdCallError)) console.error('stack read failed', e);
    });
  };
  const stopFeed = getBridge().feed.subscribe((e) => {
    if (e.event !== 'stack') return;
    turn += 1;
    take(JSON.parse(e.data));
  }, read);
  read();
  const stopNative = getBridge().stack.onCards((p) => {
    native = p;
    emit();
  }, (e) => {
    native = { now: Date.now(), cards: [], history: [], offline: true };
    emit();
    onError?.(e);
  });
  watchers.add(emit);
  return () => {
    alive = false;
    watchers.delete(emit);
    stopFeed();
    stopNative();
  };
}
