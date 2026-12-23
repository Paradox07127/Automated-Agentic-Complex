import { useEffect, useRef, useState } from 'react';
import { getBridge, type DropItem, type StackPayload } from '../../../bridge';
import { watchStack } from '../../../bridge/stackCards';
import { AgentdCallError, call, get } from '../../../bridge/agentd';
import type { AgentScopeResponse, CharacterRuntimeResponse } from '../../../bridge/agentd-routes.generated';
import i18next from '../../../i18n';
import type { ApprovalStackItem } from '../../../features/approval';
import { isStackApproval, type StackCard } from '../../stack/model';
import { stageDrop } from '../cmd/input/selection';
import { dropChoices, dropSayOf, type DropAct, type DropKind, type DropScope } from './drop';
import { sayOrWhy, why } from './why';

type Variant = Extract<StackCard, { kind: 'notice' }>['variant'];
type Notice<V extends Variant> = Extract<StackCard, { kind: 'notice' }> & { variant: V };
type DropCard = Notice<'drop'>;

const newest = <T extends StackCard>(cards: T[]): T | null => cards.reduce<T | null>((a, c) => (a && a.at >= c.at ? a : c), null);
const newestNotice = <V extends Variant>(cards: StackCard[], variant: V) => newest(cards.filter((c): c is Notice<V> => c.kind === 'notice' && c.variant === variant && !c.collapsed));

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
  const asked = useRef(new Set<string>());
  const latestDrop = useRef<string | null>(null);
  const agentOn = useRef(agent);
  agentOn.current = agent;

  useEffect(() => {
    if (demo) return setCards(demo.cards);
    return watchStack((p) => setCards(p.cards));
  }, [demo]);

  const drop = newestNotice(cards, 'drop');
  useEffect(() => {
    // A drop a newer one displaced is offered again once that one leaves; `asked` holds the ones collapsed.
    if (!drop || latestDrop.current === drop.id || asked.current.has(drop.id)) return;
    latestDrop.current = drop.id;
    const agent = agentOn.current;
    const gone = () => latestDrop.current !== drop.id || asked.current.has(drop.id);
    setOffer(waitingOffer(drop, agent));
    void scopeOf(drop, agent)
      .then(async (scope) => {
        const web = agent && drop.items.length === 1 && drop.items[0]!.kind === 'url' && await webOn();
        if (gone()) return;
        const choices = dropChoices(drop.items, scope, agent, web);
        if (choices) return setOffer({ card: drop, scope, ...choices, busy: null, note: null });
        setOffer(null);
        return askAbout(drop, scope).then(() => putDrop(drop.id));
      })
      .catch((e: unknown) => {
        if (gone()) return;
        // Unscoped, the card keeps 问角色… (the paths go with the message) and ✕.
        const kind = dropChoices(drop.items, null, false, false)?.kind ?? 'files';
        setOffer({ card: drop, scope: null, kind, acts: [], busy: null, note: i18next.t('surfaces:bubble.dropFailed', { reason: why(e) }) });
      });
  }, [drop]);

  /** The card goes from here and from native's stack. */
  const putDrop = (id: string) => {
    asked.current.add(id);
    setOffer((o) => (o?.card.id === id ? null : o));
    void getBridge().stack.collapse(id).catch((e: unknown) => console.error('bubble: stack.collapse failed', e));
  };
  const noteDrop = (id: string, note: string) => setOffer((o) => (o?.card.id === id ? { ...o, busy: null, note } : o));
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
    const failed = await sayOrWhy(dropSayOf(a, o.kind, o.card.items, o.scope?.scope_id ?? null));
    if (failed == null) putDrop(id);
    else noteDrop(id, failed);
  };

  const approvals = cards.filter((c): c is ApprovalStackItem => isStackApproval(c) && !c.outcome).sort((a, b) => a.at - b.at);

  return {
    reminder: newestNotice(cards, 'reminder'),
    voice: newestNotice(cards, 'voice'),
    loading: newestNotice(cards, 'loading'),
    look: newestNotice(cards, 'look'),
    done: newestNotice(cards, 'done'),
    usage: newestNotice(cards, 'usage'),
    brief: newestNotice(cards, 'brief'),
    failed: newest(cards.filter((c): c is Extract<StackCard, { kind: 'error' }> => c.kind === 'error' && !c.collapsed)),
    approvals: approvals.filter((c) => !c.collapsed),
    folded: approvals.filter((c) => c.collapsed),
    all: cards,
    drop: offer && { offer, act: (a: DropAct | 'ask') => void dropAct(a), close: () => putDrop(offer.card.id) },
  };
}
