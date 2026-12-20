// Carries out card and key actions through the bridge; every action ends in a visible change or toast.
import { getBridge, type StackDecision } from '../../bridge';
import { revealedKey } from '../../bridge/platformText';
import { AgentdCallError, call } from '../../bridge/agentd';
import { completeReminder, snoozeReminder } from '../../data/reminders';
import { navRoute } from '../../shell/nav';
import { formatClock, type Severity } from '../../domain';
import { bridgeFailure, failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import type { CardAction } from '../../domain/stack';
import { isStackApproval, type StackCard } from './model';

interface StackToast {
  text: string;
  tone: Severity;
  action?: { label: string; onClick: () => void };
}

interface StackUi {
  toast: (t: StackToast | null) => void;
}

/** `cardOf` reads the stack's current card by id. */
export function useStackActions(ui: StackUi, cardOf: (id: string) => StackCard | undefined) {
  const bridge = getBridge();
  const t = i18next.t;
  const say = (text: string, tone: Severity = 'neutral') => ui.toast({ text, tone });
  // Native rejects with `declined` when the user said no to its confirm dialog.
  const notSent = (e: unknown) => say(bridgeFailure(e).code === 'declined' ? t('surfaces:stack.toast.declined') : t('surfaces:stack.toast.notSent', { reason: e instanceof Error ? e.message : String(e) }), 'danger');

  /** A card agentd already settled elsewhere (`stale`, 404, 409) needs no word. */
  const send = async (id: string, decision: StackDecision, confirmed = false) => {
    try {
      await bridge.stack.decide(id, decision, confirmed ? { confirmed: true } : undefined);
    } catch (e) {
      const code = bridgeFailure(e).code;
      if (code === 'stale' || e instanceof AgentdCallError && (e.status === 404 || e.status === 409)) return;
      // Native rejects with `partial` when the reject went through but the note's resume / continue did not.
      if (code === 'partial') return say(t('surfaces:stack.toast.partialReject'), 'warning');
      notSent(e);
    }
  };

  /** A reminder's 延后 or 完成 agentd refused (or the bridge did not send); the card stays. */
  const reminderFailed = (e: unknown, step: 'snooze' | 'complete') => {
    const f = e instanceof AgentdCallError ? { status: e.status, code: e.code, detail: e.detail ?? null } : { status: 0 };
    say(t(step === 'snooze' ? 'surfaces:stack.toast.snoozeFailed' : 'surfaces:stack.toast.completeFailed', { reason: failureText(f).text }), 'danger');
  };

  /** The card leaves for history on native's stack. */
  const collapse = (id: string) => void bridge.stack.collapse(id).catch(notSent);

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide': {
        const decision: StackDecision = { kind: 'approval', verdict: a.decision, generation: a.generation, ...(a.mode ? { mode: a.mode } : {}) };
        // Only stale settles the card; anything else leaves the approval live in agentd and its buttons here.
        bridge.stack.decide(a.id, decision, a.confirmed ? { confirmed: true } : undefined).catch((e: unknown) => {
          if (bridgeFailure(e).code !== 'stale') notSent(e);
        });
        return;
      }
      case 'answer': {
        const card = cardOf(a.id);
        const confirmed = !!card && isStackApproval(card) && a.confirmed === true;
        return void send(a.id, { kind: 'answer', expected_version: a.expected_version, answers: a.answers }, confirmed);
      }
      case 'cancel-question':
        return void send(a.id, { kind: 'cancel-question', expected_version: a.expected_version });
      case 'accept':
        return void send(a.id, { kind: 'accept', task_id: a.task_id, delivery_id: a.delivery_id, expected_revision: a.expected_revision, generation: a.generation });
      case 'reject':
        return void send(a.id, { kind: 'reject', task_id: a.task_id, delivery_id: a.delivery_id, expected_revision: a.expected_revision, generation: a.generation, note: a.note });
      case 'collapse':
        return collapse(a.id);
      case 'dismiss':
      case 'archive': {
        // Native moves an archived error, notice or delivery to its own history, so it is not pushed again.
        const kind = cardOf(a.id)?.kind;
        if (kind === 'error' || kind === 'notice' || kind === 'delivery') collapse(a.id);
        return;
      }
      case 'download':
        return void send(a.id, { kind: 'download' });
      case 'snooze':
        snoozeReminder(a.commitment, a.minutes).then(
          (due) => {
            const until = formatClock(due * 1000);
            // The reminder is settled in agentd.
            collapse(a.id);
            say(a.minutes === 60 ? t('surfaces:stack.toast.snoozedHour', { time: until }) : t('surfaces:stack.toast.snoozedMinutes', { count: a.minutes, time: until }));
          },
          (e: unknown) => reminderFailed(e, 'snooze'),
        );
        return;
      case 'complete':
        completeReminder(a.commitment).then(
          () => collapse(a.id),
          (e: unknown) => reminderFailed(e, 'complete'),
        );
        return;
      case 'open':
        say(a.message);
        return bridge.window.openMain(navRoute(a.to));
      case 'jump-terminal':
        bridge.open.jumpToSession(a.sessionId).then(
          () => {
            say(t('surfaces:stack.toast.jumped', { id: a.sessionId }));
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say(t('surfaces:stack.toast.markSessionFailed'), 'warning'));
          },
          (e: unknown) => say(t('surfaces:stack.toast.jumpFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger'),
        );
        return;
      case 'open-session':
        bridge.open.jumpToSession(a.sessionId).then(
          () => {
            say(t('surfaces:stack.toast.openedSession', { title: a.title }));
            // agentd marks only a done or error row seen; running work is untouched.
            void call('POST', '/desktop/sessions/seen', { session_id: a.sessionId }).catch(() => say(t('surfaces:stack.toast.markReadFailed'), 'warning'));
          },
          (e: unknown) => say(t('surfaces:stack.toast.openSessionFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger'),
        );
        return;
      case 'copy':
        void bridge.clipboard.writeText(a.text);
        return say(t('surfaces:stack.toast.copied', { text: a.text }));
      case 'reveal':
        bridge.open.revealInFinder(a.path).then(
          () => say(t(revealedKey(), { name: a.path.split(/[\\/]/).at(-1) ?? a.path })),
          (e: unknown) => say(t('surfaces:stack.toast.revealFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger'),
        );
        return;
      case 'run-in-terminal':
        if (bridge.capabilities.runInTerminal) {
          bridge.open.runInTerminal(a.command).then(
            () => say(t('surfaces:stack.toast.ranInTerminal', { command: a.command })),
            (e: unknown) => {
              if (bridgeFailure(e).code !== 'declined') say(t('surfaces:stack.toast.runFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger');
            },
          );
          return;
        }
        void bridge.clipboard.writeText(a.command);
        return say(t('surfaces:stack.toast.copiedCommand', { command: a.command }));
    }
  };

  return { act };
}
