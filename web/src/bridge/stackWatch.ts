// The stack a desktop page shows: agentd's cards (`GET /stack`, feed `stack`) worded for the page, then the shell's own (`stack.onCards`).
import i18next, { tKey } from '../i18n';
import { AgentdCallError, get, post, seg } from './agentd';
import type { StackResponse } from './agentd-routes.generated';
import { getBridge } from './index';
import type { StackPayload, Unsubscribe } from './protocol';

type Card = StackPayload['cards'][number];
type Json = Record<string, unknown>;

/** The reasons agentd puts on a coding review card (sessions/tasks.py verify) with words of their own; any other reads as `unknown`. */
const CODING_REASONS = new Set(['no_verify_cmd', 'verify_rejected']);

/** What this page knows of agentd's cards beyond agentd's view: the ones it decided, which it no longer shows, and the ids
 *  agentd listed last (their steps go to agentd, any other card's to the shell). */
const settled = new Set<string>();
let agentdIds = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => { for (const w of watchers) w(); };

/** One of agentd's cards in the page's words: a question's and a review's origin line and a coding result's reason. */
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

/** This page decided agentd's card `id`: it goes at once, before agentd drops it. */
export function settleCard(id: string): void {
  settled.add(id);
  changed();
}

/** 收起 or put away: agentd's card at agentd, any other at the shell. */
export function collapseCard(id: string): Promise<void> {
  if (agentdIds.has(id)) return post<unknown>(`/stack/cards/${seg(id)}/collapse`, {}).then(() => undefined);
  return getBridge().stack.collapse(id);
}

/**
 * The desktop stack: agentd's cards first, worded and without those this page decided, then the shell's own. While the shell has lost agentd (`offline`, or its `offline` error) only the shell's own cards show.
 */
export function watchStack(cb: (p: StackPayload) => void): Unsubscribe {
  let native: StackPayload | null = null;
  let view: StackResponse | null = null;
  let alive = true;
  /** +1 at each read sent and each `stack` event: a read answers only while it is the newest. */
  let turn = 0;
  const emit = () => {
    if (!alive || native === null) return;
    const shown = native.offline ? null : view;
    agentdIds = new Set(shown?.cards.map((c) => c.id) ?? []);
    for (const id of settled) if (!agentdIds.has(id)) settled.delete(id);
    const theirs = (shown?.cards ?? []).filter((c) => !settled.has(c.id)).map((c) => worded(c) as unknown as Card);
    cb({ ...native, cards: [...theirs, ...native.cards] });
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
  }, () => {
    native = { now: Date.now(), cards: [], history: [], offline: true };
    emit();
  });
  watchers.add(emit);
  return () => {
    alive = false;
    watchers.delete(emit);
    stopFeed();
    stopNative();
  };
}
