import { useEffect, useRef, useState } from 'react';
import { getBridge, type DropItem, type SayResult, type StackPayload } from '../../../bridge';
import { watchStack } from '../../../bridge/stackCards';
import { AgentdCallError, call, get } from '../../../bridge/agentd';
import type { AgentScopeResponse, CharacterRuntimeResponse } from '../../../bridge/agentd-routes.generated';
import type { NoticeVariant } from '../../../domain';
import i18next from '../../../i18n';
import type { ApprovalStackItem } from '../../../features/approval';
import { isStackApproval, type StackCard } from '../../stack/model';
import { stageDrop } from '../cmd/input/selection';
import { dropChoices, dropSayOf, type DropAct, type DropKind, type DropScope } from './drop';
import { keepRecent } from './recent';
import { sayFailure } from './Thought';
import { why } from './why';

export type ReminderCard = Extract<StackCard, { variant: NoticeVariant }> & { variant: 'reminder' };
type DropCard = Extract<StackCard, { variant: 'drop' }>;
export type VoiceCard = Extract<StackCard, { variant: 'voice' }>;
type LoadingCard = Extract<StackCard, { variant: 'loading' }>;
type LookCard = Extract<StackCard, { variant: NoticeVariant }> & { variant: 'look' };
type DoneCard = Extract<StackCard, { variant: NoticeVariant }> & { variant: 'done' };
type UsageCard = Extract<StackCard, { variant: NoticeVariant }> & { variant: 'usage' };
type BriefCard = Extract<StackCard, { variant: NoticeVariant }> & { variant: 'brief' };
type ErrorCard = Extract<StackCard, { kind: 'error' }>;

const isReminder = (c: StackCard): c is ReminderCard => c.kind === 'notice' && c.variant === 'reminder' && !c.collapsed;
const isDrop = (c: StackCard): c is DropCard => c.kind === 'notice' && c.variant === 'drop';
const isVoice = (c: StackCard): c is VoiceCard => c.kind === 'notice' && c.variant === 'voice' && !c.collapsed;
const isLoading = (c: StackCard): c is LoadingCard => c.kind === 'notice' && c.variant === 'loading' && !c.collapsed;
const isLook = (c: StackCard): c is LookCard => c.kind === 'notice' && c.variant === 'look' && !c.collapsed;
const isDone = (c: StackCard): c is DoneCard => c.kind === 'notice' && c.variant === 'done' && !c.collapsed;
const isUsage = (c: StackCard): c is UsageCard => c.kind === 'notice' && c.variant === 'usage' && !c.collapsed;
const isBrief = (c: StackCard): c is BriefCard => c.kind === 'notice' && c.variant === 'brief' && !c.collapsed;
const isError = (c: StackCard): c is ErrorCard => c.kind === 'error' && !c.collapsed;
const newest = <T extends StackCard>(cards: T[]): T | null => cards.reduce<T | null>((a, c) => (a && a.at >= c.at ? a : c), null);

/** agentd's read scope over the drop's files; null without files, with the personal agent off, or with none it can read. */
async function scopeOf(card: DropCard, agent: boolean): Promise<DropScope | null> {
  const files = card.items.filter((i): i is Extract<DropItem, { kind: 'file' }> => i.kind === 'file');
  if (!agent || !files.length) return null;
  return call<AgentScopeResponse>('POST', '/agent/scopes', { files: files.map((f) => ({ handle: f.handle })) }).catch((e: unknown) => {
    if (e instanceof AgentdCallError && e.code === 'no_supported_files') return null;
    throw e;
  });
}

/** Whether her web access is on at all: 读网页 needs it. */
const webOn = () => get<CharacterRuntimeResponse>('/character/runtime').then((r) => r.web_access !== 'off', () => false);

/** The drop's scope and the card it gets (null: none, 快速输入 opens at once). */
async function offerOf(card: DropCard, agent: boolean) {
  const scope = await scopeOf(card, agent);
  const web = agent && card.items.length === 1 && card.items[0]!.kind === 'url' ? await webOn() : false;
  return { scope, choices: dropChoices(card.items, scope, agent, web) };
}

/** Opens 快速输入 for a drop, with its read scope when agentd can read any of its files (问角色…, or a drop with no card). */
async function askAbout(card: DropCard, scope: DropScope | null) {
  const bridge = getBridge();
  const arg = scope ? { scopeId: scope.scope_id, files: scope.files.length + scope.roots.length } : undefined;
  // Without a scope every dropped path goes with the message (`dropSay`).
  stageDrop(card.items, arg && { ...arg, unsupported: scope?.unsupported.map((u) => u.path) });
  try {
    return await (arg ? bridge.desktop.action('quickInput', JSON.stringify(arg)) : bridge.desktop.action('quickInput'));
  } catch (e) {
    stageDrop(null);
    throw e;
  }
}

/** 拖给角色 as the bubble shows it: the drop, its choices, the one on its way out and why the last did not go. */
interface DropOffer {
  card: DropCard;
  scope: DropScope | null;
  kind: DropKind;
  acts: DropAct[];
  busy: DropAct | 'ask' | null;
  note: string | null;
  /** Shown before agentd has scoped the drop: the choices it most likely gets, all waiting. */
  waiting?: boolean;
}

/** The card a file drop shows at once, while agentd scopes it: the choices as for one readable file. */
function waitingOffer(card: DropCard, agent: boolean): DropOffer | null {
  if (!agent || !card.items.some((i) => i.kind === 'file')) return null;
  const likely = dropChoices(card.items, { scope_id: '', files: [{ path: '' }], roots: [], unsupported: [] }, agent, true);
  return likely && { card, scope: null, ...likely, busy: null, note: null, waiting: true };
}

/**
 * What the bubble takes from the stack (`watchStack`): the approvals waiting on the user (oldest first; `folded` the ones ✕ put
 * away), the newest due reminder (`rem-*`), result, failed task, brief notice and 80% usage notice, the newest open voice hint, avatar loading card and
 * 屏幕识读 receipt, and the newest drop card, which offers its choices on 拖给角色 (or, with none for it, opens 快速输入) until
 * one is taken or ✕ puts it away, and then leaves native's stack. `agent`: the personal agent runs.
 */
export function useBubbleCards(demo: StackPayload | null, agent: boolean) {
  const [cards, setCards] = useState<StackCard[]>([]);
  const [offer, setOffer] = useState<DropOffer | null>(null);
  const asked = useRef<ReadonlySet<string>>(new Set());
  const latestDrop = useRef<string | null>(null);
  const agentOn = useRef(agent);
  agentOn.current = agent;

  useEffect(() => {
    if (demo) return setCards(demo.cards);
    return watchStack((p) => setCards(p.cards));
  }, [demo]);

  const drop = newest(cards.filter(isDrop));
  useEffect(() => {
    // A drop a newer one displaced is offered again once that one leaves; `asked` holds the ones collapsed.
    if (!drop || latestDrop.current === drop.id || asked.current.has(drop.id)) return;
    latestDrop.current = drop.id;
    setOffer(waitingOffer(drop, agentOn.current));
    void offerOf(drop, agentOn.current)
      .then(({ scope, choices }) => {
        if (latestDrop.current !== drop.id || asked.current.has(drop.id)) return;
        if (choices) return setOffer({ card: drop, scope, ...choices, busy: null, note: null });
        setOffer(null);
        return askAbout(drop, scope).then(() => putDrop(drop.id));
      })
      .catch((e: unknown) => {
        if (latestDrop.current !== drop.id || asked.current.has(drop.id)) return;
        // Unscoped, the card keeps 问角色… (the paths go with the message) and ✕.
        const kind = dropChoices(drop.items, null, false, false)?.kind ?? 'files';
        setOffer({ card: drop, scope: null, kind, acts: [], busy: null, note: i18next.t('surfaces:bubble.dropFailed', { reason: why(e) }) });
      });
  }, [drop]);

  /** The card goes from here and from native's stack. */
  const putDrop = (id: string) => {
    asked.current = keepRecent(asked.current, id);
    setOffer((o) => (o?.card.id === id ? null : o));
    void getBridge().stack.collapse(id).catch((e: unknown) => console.error('bubble: stack.collapse failed', e));
  };
  const noteDrop = (id: string, note: string | null) => setOffer((o) => (o?.card.id === id ? { ...o, busy: null, note } : o));
  const dropAct = async (a: DropAct | 'ask') => {
    const o = offer;
    if (!o || o.busy || o.waiting) return;
    const id = o.card.id;
    setOffer({ ...o, busy: a, note: null });
    if (a === 'ask') {
      return askAbout(o.card, o.scope).then(
        () => putDrop(id),
        (e: unknown) => noteDrop(id, i18next.t('surfaces:bubble.dropFailed', { reason: why(e) })),
      );
    }
    const r = await getBridge()
      .desktop.say(dropSayOf(a, o.kind, o.card.items, o.scope?.scope_id ?? null))
      .catch((e: unknown): SayResult => ({ ok: false, reason: 'rejected', detail: why(e) }));
    if (r.ok) putDrop(id);
    else noteDrop(id, r.reason === 'agentd' || r.reason === 'kernel' ? i18next.t(`surfaces:bubble.offerFailed.${r.reason}`) : i18next.t('surfaces:shared.sendFailed', { reason: sayFailure(r) }));
  };

  const reminder = newest(cards.filter(isReminder));
  const voice = newest(cards.filter(isVoice));
  const loading = newest(cards.filter(isLoading));
  const look = newest(cards.filter(isLook));
  const done = newest(cards.filter(isDone));
  const failed = newest(cards.filter(isError));
  const usage = newest(cards.filter(isUsage));
  const brief = newest(cards.filter(isBrief));
  const approvals = cards.filter((c): c is ApprovalStackItem => isStackApproval(c) && !c.outcome).sort((a, b) => a.at - b.at);

  return {
    reminder, voice, loading, look, done, failed, usage, brief,
    approvals: approvals.filter((c) => !c.collapsed),
    folded: approvals.filter((c) => c.collapsed),
    all: cards,
    drop: offer && { offer, act: (a: DropAct | 'ask') => void dropAct(a), close: () => putDrop(offer.card.id) },
  };
}
