import { useEffect, useRef, useState } from 'react';
import { getBridge, type DropItem } from '../../../bridge';
import type { StackPayload } from '../../../bridge/protocol';
import { watchStack } from '../../../bridge/stackWatch';
import { AgentdCallError, call, get } from '../../../bridge/agentd';
import type { AgentScopeResponse, CharacterRuntimeResponse } from '../../../bridge/agentd-routes.generated';
import { opensFiles } from '../../../data/runtime';
import i18next from '../../../i18n';
import { isAskCard } from '../../../features/approval';
import { reasonOrOff } from '../reason';
import { stageDrop } from '../cmd/input/selection';
import { dropChoices, dropSayOf, type DropAct, type DropKind, type DropScope } from './drop';
import { sayOrWhy } from './why';

type StackCard = StackPayload['cards'][number];
type Variant = Extract<StackCard, { kind: 'notice' }>['variant'];
type Notice<V extends Variant> = Extract<StackCard, { kind: 'notice' }> & { variant: V };
type DropCard = Notice<'drop'>;

const newest = <T extends StackCard>(cards: T[]): T | null => cards.reduce<T | null>((a, c) => (a && a.at >= c.at ? a : c), null);
/** The one card of `variant` the bubble shows, unless an approval, a question or a dropped file takes its place. */
export const newestNotice = <V extends Variant>(cards: StackCard[], variant: V) => newest(cards.filter((c): c is Notice<V> => c.kind === 'notice' && c.variant === variant && !c.collapsed));

/** agentd's read scope over the drop's files; null without files, for an engine that opens none, or with none it can read. */
async function scopeOf(card: DropCard, agent: boolean): Promise<DropScope | null> {
  const files = card.items.filter((i): i is Extract<DropItem, { kind: 'file' }> => i.kind === 'file');
  if (!agent || !files.length) return null;
  return call<AgentScopeResponse>('POST', '/agent/scopes', { files: files.map((f) => ({ handle: f.handle })) }).catch((e: unknown) => {
    if (e instanceof AgentdCallError && e.code === 'no_supported_files') return null;
    throw e;
  });
}

/** Whether her engine opens files and pages; one that cannot be read counts as one that opens none. */
export const opens = async (tasks: boolean) => tasks || get<CharacterRuntimeResponse>('/character/runtime').then((r) => opensFiles(false, r.routes.chat.backend), () => false);

/** Whether her web access is on at all: 读网页 needs it. */
const webOn = () => get<CharacterRuntimeResponse>('/character/runtime').then((r) => r.web.search_via !== null, () => false);

/** Opens 快速输入 for a drop, with its read scope when agentd can read any of its files (问角色, or a drop with no card). */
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

/** What the bubble takes from the stack: the approvals, then her questions (oldest first; `folded`: put away by ✕) and the newest of each notice. `tasks`: 派发任务与定时任务 runs. */
export function useBubbleCards(tasks: boolean) {
  const [cards, setCards] = useState<StackCard[]>([]);
  const [offer, setOffer] = useState<DropOffer | null>(null);
  const asked = useRef(new Set<string>());
  const latestDrop = useRef<string | undefined>(undefined);

  useEffect(() => watchStack((p) => setCards(p.cards)), []);

  const drop = newestNotice(cards, 'drop');
  useEffect(() => {
    const same = latestDrop.current === drop?.id;
    latestDrop.current = drop?.id;
    if (!drop || asked.current.has(drop.id)) return setOffer(null);
    // Turning the tasks on again must not submit a file dropped while they were off.
    if (same) {
      const plain = dropChoices(drop.items, null, false, false) ?? { kind: 'files' as const, acts: [] };
      setOffer((o) => (tasks && o ? o : { card: drop, scope: null, ...plain, busy: o?.busy ?? null, note: o?.note ?? null }));
      return;
    }
    let live = true;
    const gone = () => !live || asked.current.has(drop.id);
    setOffer(waitingOffer(drop, tasks));
    void opens(tasks)
      .then(async (agent) => {
        if (gone()) return;
        const scope = await scopeOf(drop, agent);
        if (gone()) return;
        const web = agent && drop.items.length === 1 && drop.items[0]!.kind === 'url' && await webOn();
        if (gone()) return;
        const choices = dropChoices(drop.items, scope, agent, web);
        if (choices) return setOffer({ card: drop, scope, ...choices, busy: null, note: null });
        setOffer(null);
        return askAbout(drop, scope).then(() => putDrop(drop.id));
      })
      .catch((e: unknown) => {
        if (gone()) return;
        // Unscoped, the card keeps 问角色 (the paths go with the message) and ✕.
        const kind = dropChoices(drop.items, null, false, false)?.kind ?? 'files';
        setOffer({ card: drop, scope: null, kind, acts: [], busy: null, note: i18next.t('surfaces:bubble.dropFailed', { reason: reasonOrOff(e) }) });
      });
    return () => { live = false; };
  }, [drop?.id, tasks]);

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
        (e: unknown) => noteDrop(id, i18next.t('surfaces:bubble.dropFailed', { reason: reasonOrOff(e) })),
      );
    }
    const failed = await sayOrWhy(dropSayOf(a, o.kind, o.card.items, o.scope?.scope_id ?? null));
    if (failed == null) putDrop(id);
    else noteDrop(id, failed);
  };

  const asks = cards.filter(isAskCard).sort((a, b) => Number(b.kind === 'approval') - Number(a.kind === 'approval') || a.at - b.at);

  return {
    reminder: newestNotice(cards, 'reminder'),
    voice: newestNotice(cards, 'voice'),
    done: newestNotice(cards, 'done'),
    usage: newestNotice(cards, 'usage'),
    brief: newestNotice(cards, 'brief'),
    fault: newestNotice(cards, 'failed'),
    failed: newest(cards.filter((c): c is Extract<StackCard, { kind: 'error' }> => c.kind === 'error' && !c.collapsed)),
    asks: asks.filter((c) => !c.collapsed),
    folded: asks.filter((c) => c.collapsed),
    drop: offer && { offer, act: (a: DropAct | 'ask') => void dropAct(a), close: () => putDrop(offer.card.id) },
  };
}
