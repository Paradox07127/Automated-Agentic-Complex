// Carries out the desktop cards' actions through the bridge; every action ends in a visible change or a toast.
import { formatClock } from '../../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../../bridge';
import { AgentdCallError, post, seg } from '../../../bridge/agentd';
import { collapseCard, settleCard } from '../../../bridge/stackWatch';
import { snoozeReminder } from '../../../data/reminders';
import type { CardAction } from '../../../domain/cardAction';
import { failureText } from '../../../domain/errorText';
import i18next from '../../../i18n';
import { navRoute } from '../../../shell/nav';
import { reasonOrOff } from '../reason';

export function useStackActions(ui: { toast: (t: { text: string; danger: boolean }) => void }) {
  const t = i18next.t;
  const notSent = (e: unknown) => ui.toast({ text: t('surfaces:stack.toast.notSent', { reason: reasonOrOff(e) }), danger: true });

  /** Waits for a decision on agentd's card. A card agentd already settled elsewhere (404, 409, a lapsed role approval's 400)
   *  needs no word: its next view says so. Any other failure leaves the approval live in agentd and its buttons here. */
  const decide = (id: string, sent: Promise<unknown>) =>
    sent.then(() => settleCard(id), (e: unknown) => {
      if (!(e instanceof AgentdCallError && (e.status === 404 || e.status === 409 || (e.status === 400 && e.code === 'approval_expired')))) notSent(e);
    });

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide':
        return decide(a.id, post(`/approvals/${seg(a.id)}/decision`, { decision: a.decision, generation: a.generation }));
      case 'answer':
        return decide(a.id, post<{ resume_reason?: string }>(`/agent/interactions/${seg(a.id)}/answer`, { expected_version: a.expected_version, answers: a.answers }).then((r) => {
          // Kept, but a turn of hers is running: she does not go on with it.
          if (r?.resume_reason) ui.toast({ text: t('chat:actions.failed', { what: t('chat:actions.resumeFailed'), reason: failureText({ status: 409, code: r.resume_reason }).text }), danger: true });
        }));
      case 'collapse':
      case 'archive':
        return void collapseCard(a.id).catch(notSent);
      case 'download':
        return void getBridge().stack.decide(a.id, { kind: 'download' }).catch(notSent);
      case 'snooze':
        return void Promise.all(a.commitments.map((id) => snoozeReminder(id, a.minutes))).then(
          (due) => {
            // agentd drops the card of a snoozed reminder itself.
            ui.toast({ text: t('surfaces:stack.toast.snoozedMinutes', { count: a.minutes, time: formatClock(Math.max(...due) * 1000) }), danger: false });
          },
          (e: unknown) => ui.toast({ text: t('surfaces:stack.toast.snoozeFailed', { reason: failureText(e instanceof AgentdCallError ? e : { status: 0 }).text }), danger: true }),
        );
      case 'open':
        ui.toast({ text: a.message, danger: false });
        return getBridge().window.openMain(navRoute(a.to));
    }
  };

  return { act };
}
