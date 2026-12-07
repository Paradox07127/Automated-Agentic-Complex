// Carries out card and key actions through the bridge; every action ends in a visible change or toast.
import { getBridge, type StackDecision } from '../../bridge';
import { shellPlatform } from '../../bridge/platformText';
import { AgentdCallError, call } from '../../bridge/agentd';
import { completeReminder, snoozeReminder } from '../../data/reminders';
import { navRoute } from '../../shell/nav';
import { formatClock, type Severity } from '../../domain';
import { failureText } from '../../domain/errorText';
import i18next from '../../i18n';
import type { CardAction } from './actions';
import { isStackApproval, type StackCard } from './model';

export interface StackToast {
  text: string;
  tone: Severity;
  action?: { label: string; onClick: () => void };
}

export interface StackUi {
  toast: (t: StackToast | null) => void;
}

/** Native rejects with `declined` when the user said no to its confirm dialog. */
export const declinedToast = (): string => i18next.t('surfaces:stack.toast.declined');
/** Native rejects with `partial` when the reject went through but the note's resume / continue did not. */
const partialReject = (): string => i18next.t('surfaces:stack.toast.partialReject');

/** Reply code the native shim puts on a rejected op (`stale`, `partial`, `offline` …). */
const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

/** `cardOf` reads the stack's current card by id. */
export function useStackActions(ui: StackUi, cardOf: (id: string) => StackCard | undefined) {
  const bridge = getBridge();
  const t = i18next.t;
  const say = (text: string, tone: Severity = 'neutral') => ui.toast({ text, tone });
  const notSent = (e: unknown) => say(codeOf(e) === 'declined' ? declinedToast() : t('surfaces:stack.toast.notSent', { reason: e instanceof Error ? e.message : String(e) }), 'danger');

  /** A card agentd already settled elsewhere (`stale`, 404, 409) needs no word. */
  const send = async (id: string, decision: StackDecision, confirmed = false) => {
    try {
      await (confirmed ? bridge.stack.decide(id, decision, { confirmed: true }) : bridge.stack.decide(id, decision));
    } catch (e) {
      const code = codeOf(e);
      if (code === 'stale' || e instanceof AgentdCallError && (e.status === 404 || e.status === 409)) return;
      if (code === 'partial') return say(partialReject(), 'warning');
      notSent(e);
    }
  };

  /** A reminder's 延后 or 完成 agentd refused (or the bridge did not send); the card stays. */
  const reminderFailed = (e: unknown, step: 'snooze' | 'complete') => {
    const f = e instanceof AgentdCallError ? { status: e.status, code: e.code, detail: e.detail ?? null } : { status: 0 };
    say(t(step === 'snooze' ? 'surfaces:stack.toast.snoozeFailed' : 'surfaces:stack.toast.completeFailed', { reason: failureText(f).text }), 'danger');
  };

  /** The reminder is settled in agentd: it leaves for history on native's stack. */
  const reminderSettled = (id: string) => void bridge.stack.collapse(id).catch(() => {});

  const act = (a: CardAction) => {
    switch (a.type) {
      case 'decide': {
        const decision: StackDecision = { kind: 'approval', verdict: a.decision, generation: a.generation, ...(a.mode ? { mode: a.mode } : {}) };
        // Only stale settles the card; anything else leaves the approval live in agentd and its buttons here.
        (a.confirmed ? bridge.stack.decide(a.id, decision, { confirmed: true }) : bridge.stack.decide(a.id, decision)).catch((e: unknown) => {
          if (codeOf(e) !== 'stale') notSent(e);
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
        return void bridge.stack.collapse(a.id).catch(() => {});
      case 'dismiss':
      case 'archive': {
        // Native moves an archived error, notice or delivery to its own history, so it is not pushed again.
        const kind = cardOf(a.id)?.kind;
        if (kind === 'error' || kind === 'notice' || kind === 'delivery') void bridge.stack.collapse(a.id).catch(() => {});
        return;
      }
      case 'download':
        return void send(a.id, { kind: 'download' });
      case 'snooze':
        snoozeReminder(a.commitment, a.minutes).then(
          (due) => {
            const until = formatClock(due * 1000);
            reminderSettled(a.id);
            say(a.minutes === 60 ? t('surfaces:stack.toast.snoozedHour', { time: until }) : t('surfaces:stack.toast.snoozedMinutes', { count: a.minutes, time: until }));
          },
          (e: unknown) => reminderFailed(e, 'snooze'),
        );
        return;
      case 'complete':
        completeReminder(a.commitment).then(
          () => reminderSettled(a.id),
          (e: unknown) => reminderFailed(e, 'complete'),
        );
        return;
      case 'open':
        say(a.message);
        return bridge.window.openMain(navRoute(a.to));
      case 'jump-terminal':
        Promise.resolve(bridge.open.jumpToSession(a.sessionId)).then(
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
        Promise.resolve(bridge.open.revealInFinder(a.path)).then(
          () => say(t(shellPlatform() === 'windows' ? 'surfaces:stack.toast.revealedWindows' : 'surfaces:stack.toast.revealed', { name: a.path.split(/[\\/]/).at(-1) ?? a.path })),
          (e: unknown) => say(t('surfaces:stack.toast.revealFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger'),
        );
        return;
      case 'run-in-terminal':
        if (bridge.capabilities.runInTerminal) {
          Promise.resolve(bridge.open.runInTerminal(a.command)).then(
            () => say(t('surfaces:stack.toast.ranInTerminal', { command: a.command })),
            (e: unknown) => {
              if (codeOf(e) !== 'declined') say(t('surfaces:stack.toast.runFailed', { reason: e instanceof Error ? e.message : String(e) }), 'danger');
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
