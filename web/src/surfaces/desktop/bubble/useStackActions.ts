// Carries out the desktop cards' actions through the bridge; every action ends in a visible change or a toast.
import { useRef } from 'react';
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../../bridge';
import { AgentdCallError, post, seg } from '../../../bridge/agentd';
import { collapseCard, settleCard } from '../../../bridge/stackWatch';
import { snoozeReminder } from '../../../data/reminders';
import type { CardAction } from '../../../domain/cardAction';
import i18next from '../../../i18n';
import { navRoute } from '../../../shell/nav';
import { reasonOrOff } from '../reason';

/** 409 codes of an answer that did not go out: its question waits on. */
const UNSENT: ReadonlySet<string> = new Set(['conversation_not_active', 'interaction_character_changed', 'plugin_off', 'no_character']);

export function useStackActions(ui: { toast: (t: { text: string; danger: boolean }) => void }) {
  const t = i18next.t;
  const notSent = (e: unknown) => ui.toast({ text: t('surfaces:stack.toast.notSent', { reason: reasonOrOff(e) }), danger: true });

  /** Cards whose decision is on its way: they take no other. */
  const deciding = useRef(new Set<string>());
  /** Waits for a decision on agentd's card. A card agentd already settled elsewhere needs no word: its next view says so.
   *  Any other failure leaves the card live in agentd and its buttons here. */
  const decide = (id: string, version: number, send: () => Promise<unknown>) => {
    if (deciding.current.has(id)) return;
    deciding.current.add(id);
    return send().then(() => settleCard(id, version), (e: unknown) => {
      if (!(e instanceof AgentdCallError && (e.status === 404 || (e.status === 409 && !UNSENT.has(e.code))))) notSent(e);
    }).finally(() => deciding.current.delete(id));
  };

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide':
        return decide(a.id, a.generation, () => post(`/approvals/${seg(a.id)}/decision`, { decision: a.decision, generation: a.generation }));
      case 'answer':
        return decide(a.id, a.expected_version, () => post(`/agent/interactions/${seg(a.id)}/answer`, { expected_version: a.expected_version, answers: a.answers }));
      case 'collapse':
      case 'archive':
        return void collapseCard(a.id).catch(notSent);
      case 'download':
        return void getBridge().stack.decide(a.id).catch(notSent);
      case 'snooze':
        return void Promise.all(a.reminders.map((r) => snoozeReminder(r, a.minutes))).then(
          (due) => {
            // agentd drops the card of a snoozed reminder itself.
            ui.toast({ text: t('surfaces:stack.toast.snoozedMinutes', { count: a.minutes, time: formatClock(Math.max(...due) * 1000) }), danger: false });
          },
          (e: unknown) => ui.toast({ text: t('surfaces:stack.toast.snoozeFailed', { reason: reasonOrOff(e) }), danger: true }),
        );
      case 'open':
        ui.toast({ text: a.message, danger: false });
        return getBridge().window.openMain(navRoute(a.to));
    }
  };

  return { act };
}
