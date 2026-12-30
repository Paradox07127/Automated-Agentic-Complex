// The stack a desktop page shows: agentd's cards (`GET /stack`, feed `stack`), then the shell's own (`stack.onCards`).
import { fromApproval, fromInteraction, type WireApproval, type WireInteraction } from '../domain';
import { AgentdCallError, get, post, seg } from './agentd';
import type { StackResponse } from './agentd-routes.generated';
import { getBridge } from './index';
import type { StackPayload, Unsubscribe } from './protocol';

type Card = StackPayload['cards'][number];

/** What this page knows of agentd's cards beyond agentd's view: the ones it decided (`cardKey`), which it no longer shows, and the ids
 *  agentd listed last (their steps go to agentd, any other card's to the shell). */
const settled = new Set<string>();
let agentdIds = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => { for (const w of watchers) w(); };

/** The bubble's card for one of agentd's; none for a finished task, which agentd lists for the shell. */
function shownCards(c: StackResponse['cards'][number]): Card[] {
  const { id, at, collapsed } = c;
  if (c.kind === 'approval') return [{ id, at, ...(collapsed && { collapsed }), kind: 'approval', item: fromApproval(c.approval as WireApproval, c.fetched_at!) }];
  if (c.kind === 'question') return [{ id, at, ...(collapsed && { collapsed }), kind: 'question', item: fromInteraction(c.request as WireInteraction) }];
  return c.kind === 'delivery' ? [] : [c as unknown as Card];
}

/** A card as it stood when decided: a question she could not go on with comes back under its id with a new revision. */
const cardKey = (id: string, version: number | undefined) => `${id}:${version}`;
const keyOf = (c: StackResponse['cards'][number]) => cardKey(c.id, c.approval?.generation ?? c.request?.revision);

/** This page decided agentd's card `id` at `version`: it goes at once, before agentd drops it. */
export function settleCard(id: string, version: number): void {
  settled.add(cardKey(id, version));
  changed();
}

/** 收起 or put away: agentd's card at agentd, any other at the shell. */
export function collapseCard(id: string): Promise<void> {
  if (agentdIds.has(id)) return post<unknown>(`/stack/cards/${seg(id)}/collapse`, {}).then(() => undefined);
  return getBridge().stack.collapse(id);
}

/**
 * The desktop stack: agentd's cards first, without those this page decided, then the shell's own. While the shell has lost agentd (`offline`, or its `offline` error) only the shell's own cards show, and after that agentd's as it lists them anew.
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
    const keys = new Set(shown?.cards.map(keyOf));
    for (const key of settled) if (!keys.has(key)) settled.delete(key);
    const theirs = (shown?.cards ?? []).filter((c) => !settled.has(keyOf(c))).flatMap(shownCards);
    cb({ ...native, cards: [...theirs, ...native.cards] });
  };
  const take = (body: unknown) => {
    view = body as StackResponse;
    emit();
  };
  const read = () => {
    const mine = ++turn;
    void get<StackResponse>('/stack').then((body) => {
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
  const takeNative = (p: StackPayload) => {
    const back = native?.offline && !p.offline;
    native = p;
    if (p.offline) {
      turn += 1;
      view = null;
    }
    emit();
    if (back) read();
  };
  const stopNative = getBridge().stack.onCards(takeNative, () => takeNative({ now: Date.now(), cards: [], offline: true }));
  watchers.add(emit);
  return () => {
    alive = false;
    watchers.delete(emit);
    stopFeed();
    stopNative();
  };
}
