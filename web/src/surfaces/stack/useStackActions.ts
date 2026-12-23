// Carries out the desktop cards' actions through the bridge; every action ends in a visible change or a toast.
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { getBridge } from '../../bridge';
import { AgentdCallError, post, seg } from '../../bridge/agentd';
import { collapseCard, settleCard } from '../../bridge/stackCards';
import { snoozeReminder } from '../../data/reminders';
import type { CardAction } from '../../domain/stack';
import { bridgeFailure, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import { navRoute } from '../../shell/nav';
import type { StackCard } from './model';

const RECEIPT = {
  allow: 'features:approval.receiptText.approved',
  allow_session: 'features:approval.receiptText.approvedSession',
  deny: 'features:approval.receiptText.denied',
} as const;

/** `cardOf` reads the stack's current card by id. */
export function useStackActions(ui: { toast: (t: { text: string; danger: boolean }) => void }, cardOf: (id: string) => StackCard | undefined) {
  const t = i18next.t;
  // Native answers `declined` when the user said no to the confirm agentd asked for.
  const notSent = (e: unknown) => ui.toast({ text: bridgeFailure(e).code === 'declined' ? t('surfaces:stack.toast.declined') : t('surfaces:stack.toast.notSent', { reason: errorText(e) }), danger: true });

  /** Waits for a decision on agentd's card. A card agentd already settled elsewhere (404, 409, a lapsed role approval's 400)
   *  needs no word: its next view says so. Any other failure leaves the approval live in agentd and its buttons here. */
  const decide = (sent: Promise<unknown>, settled: () => void) =>
    void sent.then(settled, (e: unknown) => {
      if (!(e instanceof AgentdCallError && (e.status === 404 || e.status === 409 || (e.status === 400 && e.code === 'approval_expired')))) notSent(e);
    });
  const settle = (id: string, verdict: keyof typeof RECEIPT) => settleCard(id, t(RECEIPT[verdict]), verdict === 'deny' ? 'denied' : 'approved');

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide':
        return decide(post(`/approvals/${seg(a.id)}/decision`, { decision: a.decision, generation: a.generation }), () => settle(a.id, a.decision));
      case 'answer': {
        const card = cardOf(a.id);
        if (card?.kind !== 'question') return;
        // The answer is one of the options' labels; its place in approval_answers is the verdict, allow / deny on a row that lacks it.
        const at = card.item.questions[0]?.options.findIndex((o) => o.label === a.text) ?? -1;
        const verdict = (card.item.approval_answers ?? (['allow', 'deny'] as const))[at] ?? 'allow';
        return decide(post(`/agent/interactions/${seg(a.id)}/answer`, { expected_version: a.expected_version, answers: a.answers }), () => settle(a.id, verdict));
      }
      case 'cancel-question':
        return decide(post(`/agent/interactions/${seg(a.id)}/dismiss`, { expected_version: a.expected_version }), () => settleCard(a.id, t('features:approval.receiptText.cancelledRequest'), 'denied'));
      case 'collapse':
      case 'archive':
        return void collapseCard(a.id).catch(notSent);
      case 'download':
        return void getBridge().stack.decide(a.id, { kind: 'download' }).catch(notSent);
      case 'snooze':
        return void Promise.all(a.commitments.map((id) => snoozeReminder(id, a.minutes))).then(
          (due) => {
            // The reminder is settled in agentd.
            act({ type: 'collapse', id: a.id });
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
